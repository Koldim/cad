/** Coin / exchange visual marks — SVG CDN with letter fallback. */

const COIN_CDN =
  "https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/32/color";

const KNOWN = new Set([
  "btc",
  "eth",
  "sol",
  "bnb",
  "xrp",
  "ada",
  "doge",
  "dot",
  "avax",
  "matic",
  "link",
  "ltc",
  "atom",
  "uni",
  "near",
  "apt",
  "arb",
  "op",
  "sui",
  "pepe",
  "ton",
  "trx",
  "shib",
  "wld",
  "inj",
  "tia",
  "stx",
]);

export function coinIconUrl(base: string): string | null {
  const s = base.toLowerCase();
  if (!KNOWN.has(s)) return null;
  return `${COIN_CDN}/${s}.png`;
}

export const EXCHANGE_SHORT: Record<string, string> = {
  bybit: "Byb",
  gate: "Gat",
  bingx: "Bin",
  okx: "OKX",
  kucoin: "KC",
  bitunix: "BU",
  coinw: "CW",
  phemex: "PH",
  xt: "XT",
  blofin: "BF",
};

export const EXCHANGE_TONE: Record<string, string> = {
  bybit: "ex-bybit",
  gate: "ex-gate",
  bingx: "ex-bingx",
  okx: "ex-okx",
  kucoin: "ex-kucoin",
  bitunix: "ex-bitunix",
  coinw: "ex-coinw",
  phemex: "ex-phemex",
  xt: "ex-xt",
  blofin: "ex-blofin",
};
