import { CHAIN_IDS, type ChainId } from "@cad/shared";

export interface GasWorkerConfig {
  redisUrl: string;
  mode: "auto" | "live" | "mock";
  pollMs: number;
  staleMs: number;
  healthPort: number;
  chains: ChainId[];
  /** Typical swap gas units per chain */
  swapGasUnits: Record<ChainId, number>;
  /** Gwei above → high */
  highGwei: Record<ChainId, number>;
  rpcUrls: Partial<Record<ChainId, string>>;
}

export function loadConfig(): GasWorkerConfig {
  const modeRaw = (process.env.GAS_MODE ?? "auto").toLowerCase();
  const mode =
    modeRaw === "mock" || modeRaw === "live" || modeRaw === "auto"
      ? modeRaw
      : "auto";

  const chains = (process.env.GAS_CHAINS ?? "arbitrum,base,bsc,polygon")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ChainId => (CHAIN_IDS as string[]).includes(s));

  return {
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    mode,
    pollMs: Number(process.env.GAS_POLL_MS ?? 20_000),
    staleMs: Number(process.env.GAS_STALE_MS ?? 60_000),
    healthPort: Number(process.env.GAS_WORKER_HEALTH_PORT ?? 3012),
    chains: chains.length ? chains : [...CHAIN_IDS],
    swapGasUnits: {
      arbitrum: 350_000,
      base: 250_000,
      bsc: 180_000,
      polygon: 280_000,
    },
    highGwei: {
      arbitrum: 0.15,
      base: 0.12,
      bsc: 3,
      polygon: 80,
    },
    rpcUrls: {
      arbitrum: process.env.RPC_ARBITRUM,
      base: process.env.RPC_BASE,
      bsc: process.env.RPC_BSC,
      polygon: process.env.RPC_POLYGON,
    },
  };
}
