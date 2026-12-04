import http from "node:http";
import {
  RedisChannels,
  RedisKeys,
  type ExchangeId,
  type WalletAssetStatus,
} from "@cad/shared";
import { Redis } from "ioredis";
import pg from "pg";
import { fetchBingxAll } from "./adapters/bingx.js";
import { fetchBybitAll } from "./adapters/bybit.js";
import { fetchGateAll } from "./adapters/gate.js";
import { fetchOkxAll } from "./adapters/okx.js";
import { fetchKucoinAll } from "./adapters/kucoin.js";
import { fetchBitunixAll } from "./adapters/bitunix.js";
import { fetchCoinwAll } from "./adapters/coinw.js";
import { fetchPhemexAll } from "./adapters/phemex.js";
import { fetchXtAll } from "./adapters/xt.js";
import { fetchBlofinAll } from "./adapters/blofin.js";
import { mockNetworks } from "./adapters/mock.js";
import type { BulkFetcher, FetchNetworksResult } from "./adapters/types.js";
import { loadConfig } from "./config.js";
import { loadCredentials, type Creds } from "./credentials.js";

const BULK: Partial<Record<ExchangeId, BulkFetcher>> = {
  gate: fetchGateAll,
  bybit: fetchBybitAll,
  bingx: fetchBingxAll,
  okx: fetchOkxAll,
  kucoin: fetchKucoinAll,
  bitunix: fetchBitunixAll,
  coinw: fetchCoinwAll,
  phemex: fetchPhemexAll,
  xt: fetchXtAll,
  blofin: fetchBlofinAll,
};

/** Exchanges that can serve deposit/withdraw status without API keys. */
const PUBLIC_OK: ReadonlySet<ExchangeId> = new Set([
  "gate",
  "bitunix",
  "coinw",
  "phemex",
  "xt",
]);

async function main(): Promise<void> {
  const cfg = loadConfig();
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const sub = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  await redis.ping();
  const db = new pg.Pool({ connectionString: cfg.databaseUrl, max: 2 });

  const health = {
    ready: false,
    lastPollAt: 0,
    mode: cfg.mode as string,
    fetched: 0,
    live: 0,
    mock: 0,
    credentials: 0,
    errors: {} as Record<string, string | null>,
  };
  startHealthServer(cfg.healthPort, () => health);

  const pollOnce = async (reason: string) => {
    const creds = await loadCredentials(db, cfg.masterKey);
    health.credentials = creds.size;
    console.log(
      `[wallet] poll (${reason}) assets=${cfg.assets.length} exchanges=${cfg.exchanges.join(",")} keys=${[...creds.keys()].join(",") || "none"}`,
    );
    const now = Date.now();
    const rows: WalletAssetStatus[] = [];
    let live = 0;
    let mock = 0;

    for (const exchange of cfg.exchanges) {
      const bulkMap = await loadExchange(
        exchange,
        cfg.assets,
        cfg.mode,
        creds.get(exchange) ?? null,
      );
      if (bulkMap.error) {
        health.errors[exchange] = bulkMap.error;
        console.warn(`[wallet] ${exchange}: ${bulkMap.error}`);
      } else {
        health.errors[exchange] = null;
      }

      for (const asset of cfg.assets) {
        const hit = bulkMap.data.get(asset.toUpperCase());
        if (!hit) continue;

        const row: WalletAssetStatus = {
          exchange: hit.exchange,
          asset: hit.asset,
          networks: hit.networks,
          ts: now,
          ttl_ms: cfg.ttlMs,
          stale: false,
          mode: hit.mode,
        };
        rows.push(row);
        if (hit.mode === "live") live += 1;
        else mock += 1;
        await redis.set(
          RedisKeys.wallet(exchange, asset),
          JSON.stringify(row),
        );
      }
    }

    const indexIds = rows.map((r) => `${r.exchange}:${r.asset}`);
    const prevIds = await redis.lrange(RedisKeys.walletIndex, 0, -1);
    const keep = new Set(indexIds);
    for (const id of prevIds) {
      if (keep.has(id)) continue;
      const [exchange, asset] = id.split(":");
      if (!exchange || !asset) continue;
      await redis.del(RedisKeys.wallet(exchange, asset));
    }
    await redis.del(RedisKeys.walletIndex);
    if (indexIds.length) {
      await redis.rpush(RedisKeys.walletIndex, ...indexIds);
    }
    await redis.publish(
      RedisChannels.wallet,
      JSON.stringify({
        type: "wallet",
        replace: true,
        data: rows,
      }),
    );

    health.lastPollAt = now;
    health.ready = true;
    health.fetched = rows.length;
    health.live = live;
    health.mock = mock;
    health.mode =
      live && mock ? "mixed" : live ? "live" : mock ? "mock" : cfg.mode;
    console.log(
      `[wallet] wrote=${rows.length} live=${live} mock=${mock} mode=${health.mode}`,
    );
  };

  setInterval(() => {
    if (!health.lastPollAt) return;
    if (Date.now() - health.lastPollAt <= cfg.staleMs) return;
    void (async () => {
      const ids = await redis.lrange(RedisKeys.walletIndex, 0, -1);
      for (const id of ids) {
        const [exchange, asset] = id.split(":");
        if (!exchange || !asset) continue;
        const raw = await redis.get(RedisKeys.wallet(exchange, asset));
        if (!raw) continue;
        try {
          const row = JSON.parse(raw) as WalletAssetStatus;
          if (!row.stale) {
            row.stale = true;
            await redis.set(
              RedisKeys.wallet(exchange, asset),
              JSON.stringify(row),
            );
          }
        } catch {
          /* ignore */
        }
      }
    })();
  }, 10_000);

  await sub.subscribe(RedisChannels.walletCmd, RedisChannels.credentials);
  sub.on("message", (ch, message) => {
    try {
      if (ch === RedisChannels.credentials) {
        void pollOnce("credentials");
        return;
      }
      const msg = JSON.parse(message) as { type?: string };
      if (msg.type === "force_poll") {
        void pollOnce("force");
      }
    } catch {
      /* ignore */
    }
  });

  await pollOnce("boot");
  setInterval(() => void pollOnce("interval"), cfg.pollMs);

  console.log(
    `[wallet] worker up mode=${cfg.mode} poll=${cfg.pollMs}ms health=:${cfg.healthPort}`,
  );
}

async function loadExchange(
  exchange: ExchangeId,
  assets: string[],
  mode: "auto" | "live" | "mock",
  creds: Creds | null,
): Promise<{ data: Map<string, FetchNetworksResult>; error: string | null }> {
  if (mode === "mock") {
    const data = new Map<string, FetchNetworksResult>();
    for (const a of assets) data.set(a.toUpperCase(), mockNetworks(exchange, a));
    return { data, error: null };
  }

  const fetcher = BULK[exchange];
  if (!fetcher) {
    return { data: new Map(), error: `no fetcher for ${exchange}` };
  }

  const needsKey = !PUBLIC_OK.has(exchange);
  if (needsKey && !creds) {
    // No silent mock: UI sees WITHDRAW_UNKNOWN until Admin keys are pasted.
    return {
      data: new Map(),
      error: "no credentials — waiting for Admin keys",
    };
  }

  try {
    const data = await fetcher(assets, creds);
    // Never fill gaps with mock when chasing live — missing asset = unknown route.
    return { data, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Fail-safe: empty (UNKNOWN), never substitute fixtures after a live attempt.
    return { data: new Map(), error: msg };
  }
}

function startHealthServer(
  port: number,
  get: () => {
    ready: boolean;
    lastPollAt: number;
    mode: string;
    fetched: number;
    live: number;
    mock: number;
    credentials: number;
    errors: Record<string, string | null>;
  },
): void {
  const server = http.createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "";
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "wallet-worker" }));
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
    console.log(`[wallet] health on :${port}`);
  });
}

main().catch((err) => {
  console.error("[wallet] fatal", err);
  process.exit(1);
});
