import type { ExchangeId } from "@cad/shared";

/** Split BASE/QUOTE; returns null if malformed. */
export function splitSymbol(symbol: string): { base: string; quote: string } | null {
  const parts = symbol.trim().toUpperCase().split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { base: parts[0], quote: parts[1] };
}

/**
 * Spot trade deep-link for a CEX + BASE/QUOTE pair.
 * Built from exchange + symbol only (works in mock and live).
 */
export function spotTradeUrl(
  exchange: ExchangeId,
  symbol: string,
): string | null {
  const pair = splitSymbol(symbol);
  if (!pair) return null;
  const { base, quote } = pair;

  switch (exchange) {
    case "bybit":
      // https://www.bybit.com/trade/spot/BTC/USDT
      return `https://www.bybit.com/trade/spot/${base}/${quote}`;
    case "gate":
      // https://www.gate.io/trade/BTC_USDT
      return `https://www.gate.io/trade/${base}_${quote}`;
    case "bingx":
      // https://bingx.com/en/spot/BTCUSDT/
      return `https://bingx.com/en/spot/${base}${quote}/`;
    case "okx":
      // https://www.okx.com/trade-spot/btc-usdt
      return `https://www.okx.com/trade-spot/${base.toLowerCase()}-${quote.toLowerCase()}`;
    case "kucoin":
      return `https://www.kucoin.com/trade/${base.toUpperCase()}-${quote.toUpperCase()}`;
    case "bitunix":
      return `https://www.bitunix.com/spot-trade/${base.toUpperCase()}${quote.toUpperCase()}`;
    case "coinw":
      return `https://www.coinw.com/front/spot/${base.toUpperCase()}_${quote.toUpperCase()}`;
    case "phemex":
      return `https://phemex.com/spot/trade/${base.toUpperCase()}${quote.toUpperCase()}`;
    case "xt":
      return `https://www.xt.com/en/trade/spot/${base.toLowerCase()}_${quote.toLowerCase()}`;
    case "blofin":
      return `https://blofin.com/spot/${base.toUpperCase()}-${quote.toUpperCase()}`;
    default:
      return null;
  }
}
