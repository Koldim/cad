/**
 * Curated liquid USDT spot pairs present on Bybit ∩ Gate ∩ BingX (manual set).
 * Categories drive the operator filter: Все / Основные / Альты / Мем.
 * Maintain here — not in UI components.
 */

export type PairCategoryId = "majors" | "alts" | "memes";

export type PairCategoryFilter = "all" | PairCategoryId;

/** BASE tickers → category (symbol is BASE/USDT). */
export const PAIR_CATEGORY_BY_BASE: Record<string, PairCategoryId> = {
  // Основные
  BTC: "majors",
  ETH: "majors",
  SOL: "majors",
  BNB: "majors",
  XRP: "majors",
  ADA: "majors",
  AVAX: "majors",
  DOT: "majors",
  LINK: "majors",
  LTC: "majors",
  TRX: "majors",
  ATOM: "majors",
  NEAR: "majors",
  APT: "majors",
  SUI: "majors",
  TON: "majors",
  // Альты
  ARB: "alts",
  OP: "alts",
  FIL: "alts",
  ICP: "alts",
  UNI: "alts",
  AAVE: "alts",
  INJ: "alts",
  SEI: "alts",
  TIA: "alts",
  RENDER: "alts",
  FET: "alts",
  WLD: "alts",
  STX: "alts",
  IMX: "alts",
  HBAR: "alts",
  ALGO: "alts",
  VET: "alts",
  GRT: "alts",
  ENS: "alts",
  SAND: "alts",
  MANA: "alts",
  AXS: "alts",
  CRV: "alts",
  LDO: "alts",
  MKR: "alts",
  // Мем
  DOGE: "memes",
  SHIB: "memes",
  PEPE: "memes",
  FLOKI: "memes",
  BONK: "memes",
  WIF: "memes",
  MEME: "memes",
  ORDI: "memes",
  BOME: "memes",
  PEOPLE: "memes",
};

/** Ordered universe (majors → alts → memes). */
export const DEFAULT_PAIR_UNIVERSE: string[] = Object.keys(PAIR_CATEGORY_BY_BASE).map(
  (base) => `${base}/USDT`,
);

export const PAIR_CATEGORY_LABEL_RU: Record<PairCategoryFilter, string> = {
  all: "Все",
  majors: "Основные",
  alts: "Альты",
  memes: "Мем",
};

export function pairCategoryOf(symbol: string): PairCategoryId | null {
  const base = symbol.split("/")[0]?.toUpperCase() ?? "";
  return PAIR_CATEGORY_BY_BASE[base] ?? null;
}

export function pairsInCategory(filter: PairCategoryFilter): string[] {
  if (filter === "all") return [...DEFAULT_PAIR_UNIVERSE];
  return DEFAULT_PAIR_UNIVERSE.filter((s) => pairCategoryOf(s) === filter);
}

/** Compact env form: BTCUSDT,ETHUSDT,… */
export function defaultSymbolsEnvList(): string {
  return DEFAULT_PAIR_UNIVERSE.map((s) => s.replace("/", "")).join(",");
}

export function symbolMatchesCategory(
  symbol: string,
  filter: PairCategoryFilter,
): boolean {
  if (filter === "all") return true;
  return pairCategoryOf(symbol) === filter;
}
