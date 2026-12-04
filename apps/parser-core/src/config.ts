import {
  DEFAULT_FEE_TABLE,
  DEFAULT_PAIR_UNIVERSE,
  EXCHANGE_IDS,
  type ExchangeId,
  type FeeTable,
  normalizeSymbol,
} from "@cad/shared";

export interface ParserConfig {
  redisUrl: string;
  mode: "auto" | "live" | "mock";
  enabledExchanges: ExchangeId[];
  bybitWsUrl: string;
  gateWsUrl: string;
  bingxWsUrl: string;
  okxWsUrl: string;
  kucoinRestUrl: string;
  bitunixRestUrl: string;
  coinwRestUrl: string;
  phemexRestUrl: string;
  xtRestUrl: string;
  blofinRestUrl: string;
  symbols: string[]; // normalized BASE/QUOTE
  heartbeatMs: number;
  staleMs: number;
  healthPort: number;
  orderbookDepth: number;
  referenceNotionalUsdt: number;
  minNetPct: number;
  /** Redis/UI floor; compute may keep lower for local logic. */
  publishMinNetPct: number;
  fees: FeeTable;
  spreadRecomputeMs: number;
}

function parseExchanges(raw: string | undefined): ExchangeId[] {
  if (!raw?.trim()) return [...EXCHANGE_IDS];
  const set = new Set(EXCHANGE_IDS);
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ExchangeId => set.has(s as ExchangeId));
}

function parseFee(envKey: string, fallback: number): number {
  const v = process.env[envKey];
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(): ParserConfig {
  const modeRaw = (process.env.PARSER_MODE ?? "auto").toLowerCase();
  // back-compat: bybit → live
  const mode =
    modeRaw === "mock"
      ? "mock"
      : modeRaw === "live" || modeRaw === "bybit"
        ? "live"
        : "auto";

  const defaultSymbols = DEFAULT_PAIR_UNIVERSE.map((s) =>
    s.replace("/", ""),
  ).join(",");
  const symbols = (
    process.env.SYMBOLS ??
    process.env.BYBIT_SYMBOLS ??
    defaultSymbols
  )
    .split(",")
    .map((s) => normalizeSymbol(s.trim()))
    .filter(Boolean);

  const fees: FeeTable = {
    taker: {
      bybit: parseFee("FEE_TAKER_BYBIT", DEFAULT_FEE_TABLE.taker.bybit),
      gate: parseFee("FEE_TAKER_GATE", DEFAULT_FEE_TABLE.taker.gate),
      bingx: parseFee("FEE_TAKER_BINGX", DEFAULT_FEE_TABLE.taker.bingx),
      okx: parseFee("FEE_TAKER_OKX", DEFAULT_FEE_TABLE.taker.okx),
      kucoin: parseFee("FEE_TAKER_KUCOIN", DEFAULT_FEE_TABLE.taker.kucoin),
      bitunix: parseFee("FEE_TAKER_BITUNIX", DEFAULT_FEE_TABLE.taker.bitunix),
      coinw: parseFee("FEE_TAKER_COINW", DEFAULT_FEE_TABLE.taker.coinw),
      phemex: parseFee("FEE_TAKER_PHEMEX", DEFAULT_FEE_TABLE.taker.phemex),
      xt: parseFee("FEE_TAKER_XT", DEFAULT_FEE_TABLE.taker.xt),
      blofin: parseFee("FEE_TAKER_BLOFIN", DEFAULT_FEE_TABLE.taker.blofin),
    },
    withdraw_pct: parseFee(
      "FEE_WITHDRAW_PCT",
      DEFAULT_FEE_TABLE.withdraw_pct,
    ),
  };

  return {
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    mode,
    enabledExchanges: parseExchanges(process.env.ENABLED_EXCHANGES),
    bybitWsUrl:
      process.env.BYBIT_WS_URL ?? "wss://stream.bybit.com/v5/public/spot",
    gateWsUrl: process.env.GATE_WS_URL ?? "wss://api.gateio.ws/ws/v4/",
    bingxWsUrl:
      process.env.BINGX_WS_URL ?? "wss://open-api-ws.bingx.com/market",
    okxWsUrl:
      process.env.OKX_WS_URL ?? "wss://ws.okx.com:8443/ws/v5/public",
    kucoinRestUrl: process.env.KUCOIN_REST_URL ?? "https://api.kucoin.com",
    bitunixRestUrl:
      process.env.BITUNIX_REST_URL ?? "https://openapi.bitunix.com",
    coinwRestUrl: process.env.COINW_REST_URL ?? "https://api.coinw.com",
    phemexRestUrl: process.env.PHEMEX_REST_URL ?? "https://api.phemex.com",
    xtRestUrl: process.env.XT_REST_URL ?? "https://sapi.xt.com",
    blofinRestUrl:
      process.env.BLOFIN_REST_URL ?? "https://openapi.blofin.com",
    symbols,
    heartbeatMs: Number(process.env.PARSER_HEARTBEAT_MS ?? 5000),
    staleMs: Number(process.env.PARSER_STALE_MS ?? 15000),
    healthPort: Number(process.env.PARSER_HEALTH_PORT ?? 3010),
    orderbookDepth: Number(process.env.ORDERBOOK_DEPTH ?? 20),
    referenceNotionalUsdt: Number(
      process.env.REFERENCE_NOTIONAL_USDT ?? 500,
    ),
    minNetPct: Number(process.env.MIN_NET_PCT ?? -0.2),
    /**
     * Board publish floor. Arm uses Learning min_net (earn density ≥1.0%).
     * Default −1.0 keeps quiet-market multi-venue mesh visible after fees
     * (0.1 / −0.15 left only 0–3 rows when gross≈0).
     */
    publishMinNetPct: Number(
      process.env.PARSER_SPREAD_PUBLISH_MIN_PCT ?? -1.0,
    ),
    fees,
    spreadRecomputeMs: Number(process.env.SPREAD_RECOMPUTE_MS ?? 750),
  };
}
