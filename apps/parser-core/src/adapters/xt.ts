import {
  fromXtSymbol,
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

export interface XtAdapterOptions {
  /** Public REST base, default https://sapi.xt.com */
  restBase?: string;
  /** Exchange symbols e.g. btc_usdt */
  symbols: string[];
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  /** Full poll cycle target ms (default ~5000 — XT WAF bans tight bursts). */
  pollMs?: number;
  /** Concurrent depth fetches (default 1). */
  concurrency?: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

const RATE_LIMIT_RE = /429|1015|cf_|<!doctype|cloudflare|rate.?limit|empty.?body/i;

/**
 * XT Spot v4 public books via REST /v4/public/depth (no API keys).
 * VPS bursts (~50 symbols @ 500ms×5) get HTML WAF / truncated JSON → flap offline.
 * Gentle cadence + hard backoff on ban windows (same pattern as Phemex/BloFin).
 */
export class XtAdapter implements ExchangeAdapter {
  readonly id = "xt" as const;
  private stopped = false;
  private attempt = 0;
  private lastTickAt: number | null = null;
  private pingMs: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;

  constructor(private readonly opts: XtAdapterOptions) {}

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
    const pollMs = Math.max(1000, this.opts.pollMs ?? 5000);
    const started = Date.now();
    if (!this.inFlight) {
      this.inFlight = true;
      try {
        await this.pollOnce();
        this.attempt = 0;
      } catch (err) {
        this.attempt += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[xt] poll failed: ${msg}`);
        void this.emitStatus(this.deriveHealth(), msg);
        const rateLimited = RATE_LIMIT_RE.test(msg);
        // WAF ban window — back off hard (up to 5 min) so we do not deepen the ban.
        const delay = rateLimited
          ? Math.min(300_000, 20_000 * Math.max(1, this.attempt))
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
    const base = this.opts.restBase ?? "https://sapi.xt.com";
    const concurrency = Math.max(1, this.opts.concurrency ?? 1);
    const symbols = this.opts.symbols;
    let ok = 0;
    let lastErr: string | null = null;
    /** Inter-chunk pause so WAF does not see a tight burst across ~50 symbols. */
    const gapMs = Math.max(
      80,
      Math.floor(
        Math.min(800, (this.opts.pollMs ?? 5000) / Math.max(8, symbols.length)),
      ),
    );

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
          // Abort the rest of the cycle on WAF ban — further calls worsen it.
          if (RATE_LIMIT_RE.test(err)) {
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
    const limit = Math.min(100, Math.max(depth, 20));
    const url = `${base}/v4/public/depth?symbol=${encodeURIComponent(symbol)}&limit=${limit}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8_000),
      headers: {
        Accept: "application/json",
        "User-Agent": `cad-parser/1.0 (+${process.env.PUBLIC_APP_URL?.trim() || "https://example.com"})`,
      },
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
    if (!text.trim()) {
      throw new Error(`depth ${symbol} empty body HTTP ${res.status}`);
    }
    let json: {
      rc?: number;
      mc?: string;
      result?: {
        bids?: Array<[string, string] | string[]>;
        asks?: Array<[string, string] | string[]>;
      };
    };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      throw new Error(
        `depth ${symbol} non-JSON HTTP ${res.status}: ${text.slice(0, 80)}`,
      );
    }
    if (!res.ok || json.rc !== 0) {
      throw new Error(
        `depth ${symbol} ${json.rc ?? res.status}: ${json.mc ?? "fail"}`,
      );
    }
    const bids = (json.result?.bids ?? [])
      .map((r) => ({ price: Number(r[0]), qty: Number(r[1]) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.qty) && l.qty > 0)
      .sort((a, b) => b.price - a.price)
      .slice(0, depth);
    const asks = (json.result?.asks ?? [])
      .map((r) => ({ price: Number(r[0]), qty: Number(r[1]) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.qty) && l.qty > 0)
      .sort((a, b) => a.price - b.price)
      .slice(0, depth);
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const book: OrderBook = {
      exchange: this.id,
      symbol: fromXtSymbol(symbol),
      bids,
      asks,
      ts: Date.now(),
    };
    await this.opts.onBook(book);
  }
}
