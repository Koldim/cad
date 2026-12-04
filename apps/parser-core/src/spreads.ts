import { createHash } from "node:crypto";
import {
  DEFAULT_FEE_TABLE,
  computeNetSpreadPct,
  interestScore,
  makeSpreadId,
  vwapBuy,
  vwapSell,
  type ExchangeId,
  type FeeTable,
  type OrderBook,
  type SpreadMarker,
  type SpreadRow,
} from "@cad/shared";

export interface SpreadEngineConfig {
  notionalUsdt: number;
  fees: FeeTable;
  staleMs: number;
  minNetPct: number;
  exchanges: ExchangeId[];
}

/**
 * Compute cross-exchange BUY@X / SELL@Y spreads from in-memory books.
 * Net % includes taker fees (+ optional withdraw_pct from env fee table).
 */
/** Track first-seen timestamps across recompute ticks (process-local). */
const firstSeen = new Map<string, number>();

export function computeSpreads(
  books: Map<string, OrderBook>,
  cfg: SpreadEngineConfig,
): SpreadRow[] {
  const fees = cfg.fees ?? DEFAULT_FEE_TABLE;
  const bySymbol = new Map<string, Map<ExchangeId, OrderBook>>();

  for (const book of books.values()) {
    let m = bySymbol.get(book.symbol);
    if (!m) {
      m = new Map();
      bySymbol.set(book.symbol, m);
    }
    m.set(book.exchange, book);
  }

  const out: SpreadRow[] = [];
  const now = Date.now();
  const alive = new Set<string>();

  for (const [symbol, perEx] of bySymbol) {
    for (const buyEx of cfg.exchanges) {
      for (const sellEx of cfg.exchanges) {
        if (buyEx === sellEx) continue;
        const buyBook = perEx.get(buyEx);
        const sellBook = perEx.get(sellEx);
        if (!buyBook || !sellBook) continue;

        // Dead / silent legs must not form pairs — frozen books vs live
        // venues invent fake 3%+ bubbles and poison analytics.
        const buyAge = now - buyBook.ts;
        const sellAge = now - sellBook.ts;
        if (buyAge > cfg.staleMs || sellAge > cfg.staleMs) continue;

        const buy = vwapBuy(buyBook.asks, cfg.notionalUsdt);
        const sell = vwapSell(sellBook.bids, cfg.notionalUsdt);
        if (!(buy.vwap > 0) || !(sell.vwap > 0)) continue;

        const { gross_pct, fees_pct, net_pct } = computeNetSpreadPct({
          buyVwap: buy.vwap,
          sellVwap: sell.vwap,
          buyFee: fees.taker[buyEx],
          sellFee: fees.taker[sellEx],
          withdrawPct: fees.withdraw_pct,
        });

        const stale = false;
        const thin = buy.thin || sell.thin;
        const markers: SpreadMarker[] = [];
        if (thin) markers.push("THIN");
        if (!thin && net_pct > 0) markers.push("CLEAR");
        else if (!markers.length) markers.push("CAUTION");

        if (net_pct < cfg.minNetPct && !thin) {
          // still emit slightly negative for visibility if close; filter deep negatives
          if (net_pct < cfg.minNetPct - 0.5) continue;
        }

        const id = makeSpreadId(buyEx, sellEx, symbol);
        alive.add(id);
        let seen = firstSeen.get(id);
        if (seen == null) {
          seen = now;
          firstSeen.set(id, seen);
        }
        const life = now - seen;
        if (life < 25_000) markers.push("FAST");
        else if (life >= 120_000) markers.push("STABLE");

        const interest = interestScore({ netPct: net_pct, thin, stale });
        out.push({
          id,
          symbol,
          buy_exchange: buyEx,
          sell_exchange: sellEx,
          buy_vwap: buy.vwap,
          sell_vwap: sell.vwap,
          gross_pct,
          net_pct,
          fees_pct,
          interest,
          markers,
          notional_usdt: cfg.notionalUsdt,
          ts: Math.min(buyBook.ts, sellBook.ts),
          stale,
          thin,
          first_seen_at: seen,
        });
      }
    }
  }

  for (const id of [...firstSeen.keys()]) {
    if (!alive.has(id)) firstSeen.delete(id);
  }

  out.sort((a, b) => b.interest - a.interest);
  return out;
}

export function bookKey(exchange: ExchangeId, symbol: string): string {
  return `${exchange}:${symbol}`;
}

export function stableHash(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 12);
}
