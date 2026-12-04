import http from "node:http";
import {
  CHAIN_IDS,
  RedisChannels,
  RedisKeys,
  type ChainId,
  type GasRow,
} from "@cad/shared";
import { Redis } from "ioredis";
import { loadConfig } from "./config.js";

/** Public RPC fallbacks (no API key). Used when GAS_MODE=live/auto. */
const DEFAULT_RPC: Record<ChainId, string> = {
  arbitrum: "https://arb1.arbitrum.io/rpc",
  base: "https://mainnet.base.org",
  bsc: "https://bsc-dataseed.binance.org",
  polygon: "https://polygon-rpc.com",
};

const NATIVE_SEED_USDT: Record<ChainId, number> = {
  arbitrum: 3400,
  base: 3400,
  bsc: 580,
  polygon: 3400, // POL ~ priced via ETH proxy for MVP estimate
};

function mockGwei(chain: ChainId, t: number): number {
  const base: Record<ChainId, number> = {
    arbitrum: 0.04,
    base: 0.03,
    bsc: 1.2,
    polygon: 35,
  };
  const wobble = 0.15 * Math.sin(t / 18_000 + hash(chain));
  return Math.max(0.001, base[chain]! * (1 + wobble));
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return (h >>> 0) % 1000;
}

async function rpcGasPriceGwei(rpcUrl: string): Promise<number> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_gasPrice",
      params: [],
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`rpc http ${res.status}`);
  const body = (await res.json()) as { result?: string; error?: { message?: string } };
  if (body.error || !body.result) {
    throw new Error(body.error?.message ?? "no gasPrice");
  }
  const wei = BigInt(body.result);
  return Number(wei) / 1e9;
}

function estimateSwapUsdt(
  gwei: number,
  gasUnits: number,
  nativeUsdt: number,
): number {
  // cost = gasUnits * gwei * 1e-9 ETH * native_usdt
  return (gasUnits * gwei * 1e-9) * nativeUsdt;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  await redis.ping();

  const health = {
    ready: false,
    lastPollAt: 0,
    mode: cfg.mode as string,
    errors: {} as Record<string, string | null>,
  };
  startHealthServer(cfg.healthPort, () => health);

  const pollOnce = async (reason: string) => {
    console.log(`[gas] poll (${reason})`);
    const now = Date.now();
    const rows: GasRow[] = [];

    // Native prices from redis mid rates when available
    let ethUsdt = NATIVE_SEED_USDT.arbitrum;
    let bnbUsdt = NATIVE_SEED_USDT.bsc;
    try {
      const rates = await redis.hgetall(RedisKeys.ratesAssetUsdt);
      if (rates.ETH) ethUsdt = Number(rates.ETH) || ethUsdt;
      if (rates.BNB) bnbUsdt = Number(rates.BNB) || bnbUsdt;
    } catch {
      /* seed ok */
    }

    for (const chain of cfg.chains) {
      const nativeUsdt = chain === "bsc" ? bnbUsdt : ethUsdt;
      let gwei = mockGwei(chain, now);
      let mode: "live" | "mock" = "mock";
      const rpc = cfg.rpcUrls[chain] || DEFAULT_RPC[chain];
      const wantLive = cfg.mode === "live" || cfg.mode === "auto";

      if (wantLive && rpc) {
        try {
          gwei = await rpcGasPriceGwei(rpc);
          mode = "live";
          health.errors[chain] = null;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          health.errors[chain] = msg;
          if (cfg.mode === "live") {
            console.warn(`[gas] ${chain} RPC failed, using mock: ${msg}`);
          }
          gwei = mockGwei(chain, now);
          mode = "mock";
        }
      }

      const swapUsdt = estimateSwapUsdt(
        gwei,
        cfg.swapGasUnits[chain],
        nativeUsdt,
      );
      const high =
        gwei >= cfg.highGwei[chain] ||
        swapUsdt >= (chain === "bsc" ? 1.5 : 0.85);

      const row: GasRow = {
        chain,
        gwei: Number(gwei.toFixed(4)),
        native_usdt: Number(nativeUsdt.toFixed(2)),
        swap_estimate_usdt: Number(swapUsdt.toFixed(4)),
        high,
        stale: false,
        ts: now,
        mode,
      };
      rows.push(row);
      await redis.set(RedisKeys.gas(chain), JSON.stringify(row));
    }

    await redis.del(RedisKeys.gasIndex);
    if (rows.length) {
      await redis.rpush(RedisKeys.gasIndex, ...rows.map((r) => r.chain));
    }
    await redis.publish(
      RedisChannels.gas,
      JSON.stringify({ type: "gas", data: rows }),
    );

    health.lastPollAt = now;
    health.ready = true;
    health.mode = rows.every((r) => r.mode === "live")
      ? "live"
      : rows.some((r) => r.mode === "live")
        ? "mixed"
        : "mock";
    console.log(
      `[gas] chains=${rows.map((r) => `${r.chain}:${r.gwei}gwei${r.high ? "!" : ""}`).join(" ")}`,
    );
  };

  // Mark stale if overdue
  setInterval(() => {
    if (!health.lastPollAt) return;
    if (Date.now() - health.lastPollAt > cfg.staleMs) {
      void (async () => {
        for (const chain of cfg.chains) {
          const raw = await redis.get(RedisKeys.gas(chain));
          if (!raw) continue;
          try {
            const row = JSON.parse(raw) as GasRow;
            if (!row.stale) {
              row.stale = true;
              await redis.set(RedisKeys.gas(chain), JSON.stringify(row));
            }
          } catch {
            /* ignore */
          }
        }
      })();
    }
  }, 5_000);

  await pollOnce("boot");
  setInterval(() => void pollOnce("interval"), cfg.pollMs);

  console.log(
    `[gas] worker up mode=${cfg.mode} chains=${cfg.chains.join(",")} poll=${cfg.pollMs}ms`,
  );
}

function startHealthServer(
  port: number,
  get: () => {
    ready: boolean;
    lastPollAt: number;
    mode: string;
    errors: Record<string, string | null>;
  },
): void {
  const server = http.createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "";
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "gas-worker" }));
      return;
    }
    if (path === "/readyz") {
      const h = get();
      res.writeHead(h.ready ? 200 : 503, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(h));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, () => {
    console.log(`[gas] health on :${port}`);
  });
}

// silence unused import if tree-shaken
void CHAIN_IDS;

main().catch((err) => {
  console.error("[gas] fatal", err);
  process.exit(1);
});
