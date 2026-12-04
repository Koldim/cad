import {
  fromBlofinSymbol,
  type ExchangeStatus,
  type OrderBook,
} from "@cad/shared";
import {
  backoffMs,
  type BookHandler,
  type ExchangeAdapter,
  type HeartbeatHandler,
  type StatusHandler,
} from "./types.js";

export interface BlofinAdapterOptions {
  /** Public REST base, default https://openapi.blofin.com */
  restBase?: string;
  /** Exchange symbols e.g. BTC-USDT */
  symbols: string[];
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  /** Full poll cycle target ms (default 12s — CF fronts openapi). */
  pollMs?: number;
  /** Concurrent depth fetches (default 1 — CF 1015 on burst). */
  concurrency?: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

/**
 * BloFin Spot public books via REST /api/v1/spot/market/books (no API keys).
 * Requires instType=SPOT. Cloudflare (1015/429) bans bursty IPs — keep
 * cadence slow (≈1 concurrent, multi-second cycle).
 */
export class BlofinAdapter implements ExchangeAdapter {
  readonly id = "blofin" as const;
  private stopped = false;
  private attempt = 0;
  private lastTickAt: number | null = null;
  private pingMs: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;

  constructor(private readonly opts: BlofinAdapterOptions) {}

  start(): void {
    this.stopped = false;
    void this.emitStatus("reconnecting");
    this.heartbeatTimer = setInterval(() => {
      void this.opts.onHeartbeat(this.id);
      void this.emitStatus(this.deriveHealth());
    }, this.opts.heartbeatMs);
    this.staleTimer = setInterval(() => {
      void this.emitStatus(this.deriveHealth());
    }, 2000);
    void this.pollLoop();
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.staleTimer) clearInterval(this.staleTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
  }

  private deriveHealth(): ExchangeStatus["health"] {
    if (this.lastTickAt == null) {
      return this.attempt > 0 ? "reconnecting" : "down";
    }
    if (Date.now() - this.lastTickAt > this.opts.staleMs) {
      return "degraded";
    }
    return "online";
  }

  private async emitStatus(
    health: ExchangeStatus["health"],
    lastError: string | null = null,
  ): Promise<void> {
    await this.opts.onStatus({
      id: this.id,
      health,
      ping_ms: this.pingMs,
      last_tick_at: this.lastTickAt,
      last_error: lastError,
      mode: "live",
    });
  }

  private async pollLoop(): Promise<void> {
    if (this.stopped) return;
    const pollMs = Math.max(2000, this.opts.pollMs ?? 12_000);
    const started = Date.now();
    if (!this.inFlight) {
      this.inFlight = true;
      try {
        await this.pollOnce();
        this.attempt = 0;
      } catch (err) {
        this.attempt += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[blofin] poll failed: ${msg}`);
        void this.emitStatus(this.deriveHealth(), msg);
        const rateLimited =
          /429|1015|cf_|<!doctype|cloudflare|rate.?limit/i.test(msg);
        // CF 1015 is an IP ban window — back off hard (up to 15 min).
        const delay = rateLimited
          ? Math.min(900_000, 60_000 * Math.max(1, this.attempt))
          : backoffMs(this.attempt);
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null;
          void this.pollLoop();
        }, delay);
        this.inFlight = false;
        return;
      } finally {
        this.inFlight = false;
      }
    }
    const elapsed = Date.now() - started;
    const wait = Math.max(50, pollMs - elapsed);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollLoop();
    }, wait);
  }

  private async pollOnce(): Promise<void> {
    const base = this.opts.restBase ?? "https://openapi.blofin.com";
    const concurrency = Math.max(1, this.opts.concurrency ?? 1);
    const symbols = this.opts.symbols;
    let ok = 0;
    let lastErr: string | null = null;
    /** Inter-chunk pause so CF does not see a tight burst across 50 symbols. */
    const gapMs = Math.max(50, this.opts.pollMs != null
      ? Math.floor(Math.min(800, (this.opts.pollMs ?? 12_000) / Math.max(8, symbols.length)))
      : 200);

    for (let i = 0; i < symbols.length; i += concurrency) {
      if (this.stopped) return;
      const chunk = symbols.slice(i, i + concurrency);
      const t0 = Date.now();
      const results = await Promise.all(
        chunk.map(async (sym) => {
          try {
            await this.fetchDepth(base, sym);
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        }),
      );
      this.pingMs = Date.now() - t0;
      for (const err of results) {
        if (err == null) ok += 1;
        else {
          lastErr = err;
          // Abort the rest of the cycle on CF ban — further calls worsen the ban.
          if (/429|1015|cf_|<!doctype|cloudflare|rate.?limit/i.test(err)) {
            throw new Error(err);
          }
        }
      }
      if (i + concurrency < symbols.length && gapMs > 0) {
        await new Promise((r) => setTimeout(r, gapMs));
      }
    }

    if (ok === 0) {
      throw new Error(lastErr ?? "no depth");
    }
    if (ok > 0 && this.deriveHealth() === "online") {
      void this.emitStatus("online", lastErr);
    } else if (ok > 0) {
      void this.emitStatus("online");
    }
  }

  private async fetchDepth(base: string, symbol: string): Promise<void> {
    const depth = Math.max(5, this.opts.depth);
    const size = Math.min(100, Math.max(depth, 20));
    const url =
      `${base}/api/v1/spot/market/books?instId=${encodeURIComponent(symbol)}` +
      `&instType=SPOT&size=${size}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8_000),
      headers: { Accept: "application/json" },
    });
    const text = await res.text();
    if (
      res.status === 429 ||
      text.startsWith("<") ||
      text.includes("error code: 1015")
    ) {
      throw new Error(
        `depth ${symbol} rate-limited HTTP ${res.status}: ${text.slice(0, 80)}`,
      );
    }
    let json: {
      code?: string | number;
      msg?: string;
      data?: Array<{
        bids?: Array<[string, string] | string[]>;
        asks?: Array<[string, string] | string[]>;
        ts?: string;
      }>;
    };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      throw new Error(
        `depth ${symbol} non-JSON HTTP ${res.status}: ${text.slice(0, 80)}`,
      );
    }
    const codeOk = json.code === "0" || json.code === 0;
    if (!res.ok || !codeOk) {
      throw new Error(
        `depth ${symbol} ${json.code ?? res.status}: ${json.msg ?? "fail"}`,
      );
    }
    const row = json.data?.[0];
    const bids = (row?.bids ?? [])
      .map((r) => ({ price: Number(r[0]), qty: Number(r[1]) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.qty) && l.qty > 0)
      .sort((a, b) => b.price - a.price)
      .slice(0, depth);
    const asks = (row?.asks ?? [])
      .map((r) => ({ price: Number(r[0]), qty: Number(r[1]) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.qty) && l.qty > 0)
      .sort((a, b) => a.price - b.price)
      .slice(0, depth);
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const book: OrderBook = {
      exchange: this.id,
      symbol: fromBlofinSymbol(symbol),
      bids,
      asks,
      ts: Number(row?.ts) || Date.now(),
    };
    await this.opts.onBook(book);
  }
}
