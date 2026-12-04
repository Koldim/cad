import { EXCHANGE_IDS, type ExchangeId } from "@cad/shared";

export interface BalanceWorkerConfig {
  redisUrl: string;
  databaseUrl: string;
  masterKey: string;
  mode: "auto" | "live" | "mock";
  pollMs: number;
  staleMs: number;
  healthPort: number;
  dustUsdt: number;
  referenceNotionalUsdt: number;
  referenceNotionalMode: "auto" | "fixed";
  enabledExchanges: ExchangeId[];
  /** W0: private WS → balances:ws:* (Bybit+OKX). */
  wsShadow: boolean;
  /** W1: WS also writes live balances:{ex}; REST = safety snapshot. */
  wsLive: boolean;
  /** REST safety interval for WS venues (ms). */
  restSnapshotMs: number;
}

export function loadConfig(): BalanceWorkerConfig {
  const modeRaw = (process.env.BALANCE_MODE ?? "auto").toLowerCase();
  const mode =
    modeRaw === "mock" || modeRaw === "live" || modeRaw === "auto"
      ? modeRaw
      : "auto";

  const enabled = (process.env.ENABLED_EXCHANGES ?? "bybit,gate,bingx,okx,kucoin,bitunix,coinw,phemex,xt,blofin")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ExchangeId =>
      (EXCHANGE_IDS as string[]).includes(s),
    );

  return {
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    databaseUrl:
      process.env.DATABASE_URL ?? "postgres://cad:cad@127.0.0.1:5432/cad",
    masterKey:
      process.env.MASTER_KEY ?? "change-me-generate-with-openssl-rand-hex-32",
    mode,
    // CORE4-only: 8s is fine (was 15s when 9 venues). Rates refresh each poll.
    pollMs: Number(process.env.BALANCE_POLL_MS ?? 8000),
    staleMs: Number(process.env.BALANCE_STALE_MS ?? 24000),
    healthPort: Number(process.env.BALANCE_WORKER_HEALTH_PORT ?? 3011),
    dustUsdt: Number(process.env.DUST_USDT_THRESHOLD ?? 0.01),
    referenceNotionalUsdt: Number(process.env.REFERENCE_NOTIONAL_USDT ?? 500),
    referenceNotionalMode:
      process.env.REFERENCE_NOTIONAL_MODE === "auto" ? "auto" : "fixed",
    enabledExchanges: enabled.length ? enabled : [...EXCHANGE_IDS],
    wsShadow:
      process.env.BALANCE_WS_SHADOW === "1" ||
      process.env.BALANCE_WS_SHADOW === "true" ||
      process.env.BALANCE_WS_LIVE === "1" ||
      process.env.BALANCE_WS_LIVE === "true",
    wsLive:
      process.env.BALANCE_WS_LIVE === "1" ||
      process.env.BALANCE_WS_LIVE === "true",
    restSnapshotMs: Number(process.env.BALANCE_REST_SNAPSHOT_MS ?? 45_000),
  };
}
