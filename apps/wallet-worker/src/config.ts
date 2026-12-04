import {
  DEFAULT_PAIR_UNIVERSE,
  EXCHANGE_IDS,
  type ExchangeId,
} from "@cad/shared";

export interface WalletWorkerConfig {
  redisUrl: string;
  databaseUrl: string;
  masterKey: string;
  mode: "auto" | "live" | "mock";
  pollMs: number;
  staleMs: number;
  ttlMs: number;
  healthPort: number;
  exchanges: ExchangeId[];
  assets: string[];
}

function basesFromUniverse(): string[] {
  return DEFAULT_PAIR_UNIVERSE.map((s) => s.split("/")[0]!).filter(Boolean);
}

export function loadConfig(): WalletWorkerConfig {
  const modeRaw = (process.env.WALLET_MODE ?? "auto").toLowerCase();
  const mode =
    modeRaw === "mock" || modeRaw === "live" || modeRaw === "auto"
      ? modeRaw
      : "auto";

  const exchanges = (process.env.WALLET_EXCHANGES ?? "bybit,gate,bingx,okx")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ExchangeId => (EXCHANGE_IDS as string[]).includes(s));

  const assetsRaw = process.env.WALLET_ASSETS?.trim();
  const bases = assetsRaw
    ? assetsRaw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)
    : basesFromUniverse();
  // Always include USDT — needed for guided rebalance fee/status + networks
  const assets = bases.includes("USDT") ? bases : [...bases, "USDT"];

  return {
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    databaseUrl:
      process.env.DATABASE_URL ?? "postgres://cad:cad@127.0.0.1:5432/cad",
    masterKey:
      process.env.MASTER_KEY ?? "change-me-generate-with-openssl-rand-hex-32",
    mode,
    pollMs: Number(process.env.WALLET_POLL_MS ?? 45_000),
    staleMs: Number(process.env.WALLET_STALE_MS ?? 120_000),
    ttlMs: Number(process.env.WALLET_TTL_MS ?? 90_000),
    healthPort: Number(process.env.WALLET_WORKER_HEALTH_PORT ?? 3013),
    exchanges: exchanges.length ? exchanges : [...EXCHANGE_IDS],
    assets,
  };
}
