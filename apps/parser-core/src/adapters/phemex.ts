import {
  fromPhemexSymbol,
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

export interface PhemexAdapterOptions {
  /** Public REST base, default https://api.phemex.com */
  restBase?: string;
  /** Exchange symbols e.g. sBTCUSDT */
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

type ProductMeta = {
  symbol: string;
  priceScale: number;
  baseValueScale: number;
};

let productCache: { at: number; bySym: Map<string, ProductMeta> } | null =
  null;

async function loadProductMeta(
  base: string,
): Promise<Map<string, ProductMeta>> {
  if (productCache && Date.now() - productCache.at < 300_000) {
    return productCache.bySym;
  }
  const res = await fetch(`${base}/public/products`, {
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as {
    code?: number;
    data?: {
      products?: Array<{
        symbol?: string;
        type?: string;
        status?: string;
        priceScale?: number;
        baseCurrency?: string;
      }>;
      currencies?: Array<{ currency?: string; valueScale?: number }>;
    };
  };
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new Error(`products ${json.code ?? res.status}`);
  }
  const valueScale = new Map<string, number>();
  for (const c of json.data?.currencies ?? []) {
    const cur = String(c.currency ?? "").toUpperCase();
    if (cur) valueScale.set(cur, Number(c.valueScale ?? 8));
  }
  const bySym = new Map<string, ProductMeta>();
  for (const p of json.data?.products ?? []) {
    if (p.type !== "Spot" || p.status !== "Listed") continue;
    const sym = String(p.symbol ?? "");
    if (!sym) continue;
    const baseCcy = String(p.baseCurrency ?? "").toUpperCase();
    bySym.set(sym, {
      symbol: sym,
      priceScale: Number(p.priceScale ?? 8),
      baseValueScale: valueScale.get(baseCcy) ?? 8,
    });
  }
  productCache = { at: Date.now(), bySym };
  return bySym;
}

/**
 * Phemex public spot books via REST /md/orderbook (no API keys).
 * Cadence ~500ms with small concurrency — mirrors Bitunix/CoinW REST poller.
 * Levels are scaled integers (priceEp / size Ev).
 */
export class PhemexAdapter implements ExchangeAdapter {
  readonly id = "phemex" as const;
  private stopped = false;
  private attempt = 0;
  private lastTickAt: number | null = null;
  private pingMs: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;

  constructor(private readonly opts: PhemexAdapterOptions) {}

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
        console.warn(`[phemex] poll failed: ${msg}`);
        void this.emitStatus(this.deriveHealth(), msg);
        const rateLimited =
          /429|1015|cf_|<!doctype|cloudflare|rate.?limit/i.test(msg);
        const delay = rateLimited
          ? Math.min(120_000, 15_000 * this.attempt)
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
    const base = this.opts.restBase ?? "https://api.phemex.com";
    const concurrency = Math.max(1, this.opts.concurrency ?? 5);
    const symbols = this.opts.symbols;
    const meta = await loadProductMeta(base);
    let ok = 0;
    let lastErr: string | null = null;

    const gapMs = Math.max(
      100,
      Math.floor(Math.min(1000, (this.opts.pollMs ?? 5000) / Math.max(8, symbols.length))),
    );
    for (let i = 0; i < symbols.length; i += concurrency) {
      if (this.stopped) return;
      const chunk = symbols.slice(i, i + concurrency);
      const t0 = Date.now();
      const results = await Promise.all(
        chunk.map(async (sym) => {
          try {
            await this.fetchDepth(base, sym, meta.get(sym));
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

  private async fetchDepth(
    base: string,
    symbol: string,
    meta: ProductMeta | undefined,
  ): Promise<void> {
    const depth = Math.max(5, this.opts.depth);
    const priceScale = meta?.priceScale ?? 8;
    const qtyScale = meta?.baseValueScale ?? 8;
    const url = `${base}/md/orderbook?symbol=${encodeURIComponent(symbol)}`;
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
    let json: {
      error?: { message?: string } | string | null;
      result?: {
        book?: {
          asks?: Array<[number | string, number | string]>;
          bids?: Array<[number | string, number | string]>;
        };
      };
    };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      throw new Error(
        `depth ${symbol} non-JSON HTTP ${res.status}: ${text.slice(0, 80)}`,
      );
    }
    if (!res.ok || json.error) {
      const err =
        typeof json.error === "string"
          ? json.error
          : json.error?.message ?? `HTTP ${res.status}`;
      throw new Error(`depth ${symbol}: ${err}`);
    }
    const scale = (ep: number | string, sc: number) =>
      Number(ep) / 10 ** sc;
    const parseSide = (
      rows: Array<[number | string, number | string]> | undefined,
      desc: boolean,
    ) =>
      (rows ?? [])
        .map((r) => ({
          price: scale(r[0]!, priceScale),
          qty: scale(r[1]!, qtyScale),
        }))
        .filter(
          (l) =>
            Number.isFinite(l.price) && Number.isFinite(l.qty) && l.qty > 0,
        )
        .sort((a, b) => (desc ? b.price - a.price : a.price - b.price))
        .slice(0, depth);

    const bids = parseSide(json.result?.book?.bids, true);
    const asks = parseSide(json.result?.book?.asks, false);
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const book: OrderBook = {
      exchange: this.id,
      symbol: fromPhemexSymbol(symbol),
      bids,
      asks,
      ts: Date.now(),
    };
    await this.opts.onBook(book);
  }
}
