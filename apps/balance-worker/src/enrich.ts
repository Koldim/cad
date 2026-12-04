import {
  STABLE_ASSETS,
  toUsdt,
  type BalanceAsset,
  type ExchangeBalances,
  type ExchangeId,
} from "@cad/shared";

export type RawBalance = {
  asset: string;
  free: number;
  locked: number;
};

export function enrichBalances(
  exchange: ExchangeId,
  raw: RawBalance[],
  rates: Record<string, number>,
  opts: { dustUsdt: number; mode: "live" | "mock"; staleMs: number },
): ExchangeBalances {
  const now = Date.now();
  const assets: BalanceAsset[] = [];
  let equity = 0;
  let freeUsdt = 0;

  for (const row of raw) {
    const asset = row.asset.toUpperCase();
    const free = Number(row.free) || 0;
    const locked = Number(row.locked) || 0;
    const total = free + locked;
    if (!(total > 0)) continue;

    const convTotal = toUsdt(asset, total, rates);
    const convFree = toUsdt(asset, free, rates);
    if (
      convTotal.usdt < opts.dustUsdt &&
      !STABLE_ASSETS.has(asset) &&
      !convTotal.degraded
    ) {
      // still include dust in aggregate equity but UI may hide — include all for honesty
    }

    assets.push({
      asset,
      free,
      locked,
      total,
      usdt_rate: convTotal.rate,
      usdt_value: convTotal.usdt,
      rate_ts: now,
      rate_degraded: convTotal.degraded,
    });
    equity += convTotal.usdt;
    freeUsdt += convFree.usdt;
  }

  assets.sort((a, b) => b.usdt_value - a.usdt_value);

  return {
    exchange,
    equity_usdt: equity,
    free_usdt: freeUsdt,
    assets,
    taken_at: now,
    stale: false,
    mode: opts.mode,
  };
}

/** Default mid rates when books / API unavailable (mock + bootstrap). */
export function seedRates(): Record<string, number> {
  return {
    BTC: 85000,
    ETH: 2700,
    SOL: 150,
    XRP: 0.6,
    BNB: 600,
    WLD: 0.5,
    NEAR: 2.5,
    INJ: 8,
    TIA: 2,
    STX: 0.6,
    // MIDAS 2.0 float — must not drop to usdt_value=0 when book lag
    SAND: 0.16,
    OP: 0.32,
    ARB: 0.25,
    SUI: 1.5,
  };
}

/** Common CAD arb bases + MIDAS float — inventory must not vanish from equity. */
export const DEFAULT_RATE_BASES = [
  "BTC",
  "ETH",
  "SOL",
  "BNB",
  "XRP",
  "WLD",
  "NEAR",
  "INJ",
  "TIA",
  "STX",
  "SAND",
  "OP",
  "ARB",
  "SUI",
] as const;

/** Pull mid from Redis top-of-book keys when available. */
export async function ratesFromBooks(
  getBook: (exchange: string, symbol: string) => Promise<string | null>,
  bases: string[] = [...DEFAULT_RATE_BASES],
): Promise<Record<string, number>> {
  const rates = seedRates();
  for (const base of bases) {
    for (const ex of [
      "bybit",
      "gate",
      "bingx",
      "okx",
      "kucoin",
      "bitunix",
      "coinw",
      "phemex",
      "xt",
      "blofin",
    ]) {
      const raw = await getBook(ex, `${base}/USDT`);
      if (!raw) continue;
      try {
        const book = JSON.parse(raw) as {
          bid?: number;
          ask?: number;
          bids?: Array<{ price: number } | [number, number]>;
          asks?: Array<{ price: number } | [number, number]>;
        };
        let bid = book.bid;
        let ask = book.ask;
        if (!(bid && ask) && book.bids?.[0] && book.asks?.[0]) {
          const b0 = book.bids[0];
          const a0 = book.asks[0];
          bid = Array.isArray(b0) ? Number(b0[0]) : Number(b0.price);
          ask = Array.isArray(a0) ? Number(a0[0]) : Number(a0.price);
        }
        if (bid && ask && bid > 0 && ask > 0) {
          rates[base] = (bid + ask) / 2;
          break;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return rates;
}
