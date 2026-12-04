import {
  normalizeSymbol,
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

export interface CoinwAdapterOptions {
  /** Public REST base, default https://api.coinw.com */
  restBase?: string;
  /** Exchange symbols e.g. BTC_USDT */
  symbols: string[];
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  /** Full poll cycle target ms (default ~500). */
  pollMs?: number;
  /** Concurrent depth fetches (default 5). */
  concurrency?: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

/**
 * CoinW public spot books via REST returnOrderBook (no API keys).
 * Cadence ~500ms with small concurrency — mirrors Bitunix REST poller.
 */
export class CoinwAdapter implements ExchangeAdapter {
  readonly id = "coinw" as const;
  private stopped = false;
  private attempt = 0;
  private lastTickAt: number | null = null;
  private pingMs: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;

  constructor(private readonly opts: CoinwAdapterOptions) {}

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
    const pollMs = Math.max(200, this.opts.pollMs ?? 500);
    const started = Date.now();
    if (!this.inFlight) {
      this.inFlight = true;
      try {
        await this.pollOnce();
        this.attempt = 0;
      } catch (err) {
        this.attempt += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[coinw] poll failed: ${msg}`);
        void this.emitStatus(this.deriveHealth(), msg);
        const delay = backoffMs(this.attempt);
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
    const base = this.opts.restBase ?? "https://api.coinw.com";
    const concurrency = Math.max(1, this.opts.concurrency ?? 5);
    const symbols = this.opts.symbols;
    let ok = 0;
    let lastErr: string | null = null;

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
        else lastErr = err;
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
    const url =
      `${base}/api/v1/public?command=returnOrderBook` +
      `&symbol=${encodeURIComponent(symbol)}` +
      `&size=${encodeURIComponent(String(depth))}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    const json = (await res.json()) as {
      code?: string | number;
      msg?: string;
      success?: boolean;
      data?: {
        asks?: Array<[string, string] | string[]>;
        bids?: Array<[string, string] | string[]>;
      };
    };
    const codeOk =
      String(json.code ?? "") === "200" || json.success === true;
    if (!res.ok || !codeOk) {
      throw new Error(
        `depth ${symbol} ${json.code ?? res.status}: ${json.msg ?? "fail"}`,
      );
    }
    const parseSide = (
      rows: Array<[string, string] | string[]> | undefined,
      desc: boolean,
    ) =>
      (rows ?? [])
        .map((r) => ({
          price: Number(r[0]),
          qty: Number(r[1]),
        }))
        .filter(
          (l) =>
            Number.isFinite(l.price) && Number.isFinite(l.qty) && l.qty > 0,
        )
        .sort((a, b) => (desc ? b.price - a.price : a.price - b.price))
        .slice(0, depth);

    const bids = parseSide(json.data?.bids, true);
    const asks = parseSide(json.data?.asks, false);
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const book: OrderBook = {
      exchange: this.id,
      symbol: normalizeSymbol(symbol),
      bids,
      asks,
      ts: Date.now(),
    };
    await this.opts.onBook(book);
  }
}
