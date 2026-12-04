import {
  DEFAULT_PAIR_UNIVERSE,
  EXCHANGE_IDS,
  type ExchangeId,
} from "@cad/shared";

export interface OutcomeWorkerConfig {
  redisUrl: string;
  databaseUrl: string;
  masterKey: string;
  pollMs: number;
  healthPort: number;
  lookbackDays: number;
  enabledExchanges: ExchangeId[];
  /** Compact symbols e.g. BTCUSDT — used where APIs require a pair (BingX). */
  symbols: string[];
}

export function loadConfig(): OutcomeWorkerConfig {
  const enabled = (process.env.ENABLED_EXCHANGES ?? "bybit,gate,bingx,okx,kucoin,bitunix,coinw,phemex,xt,blofin")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ExchangeId => (EXCHANGE_IDS as string[]).includes(s));

  const symbolsRaw = process.env.SYMBOLS?.trim();
  const symbols = symbolsRaw
    ? symbolsRaw
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    : [...DEFAULT_PAIR_UNIVERSE];

  return {
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    databaseUrl:
      process.env.DATABASE_URL ?? "postgres://cad:cad@127.0.0.1:5432/cad",
    masterKey:
      process.env.MASTER_KEY ?? "change-me-generate-with-openssl-rand-hex-32",
    pollMs: Number(process.env.OUTCOME_POLL_MS ?? 45_000),
    healthPort: Number(process.env.OUTCOME_WORKER_HEALTH_PORT ?? 3014),
    lookbackDays: Math.max(
      1,
      Math.min(30, Number(process.env.OUTCOME_LOOKBACK_DAYS ?? 7)),
    ),
    enabledExchanges: enabled.length ? enabled : [...EXCHANGE_IDS],
    symbols,
  };
}
