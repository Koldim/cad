import http from "node:http";
import {
  DEFAULT_FEE_TABLE,
  EXCHANGE_IDS,
  RedisChannels,
  RedisKeys,
  type BalancesAggregate,
  type ExchangeBalances,
  type ExchangeId,
  type FeeTable,
} from "@cad/shared";

type BalanceSourceTag = "ws" | "rest" | "rest_safety" | "mock";
const WS_FLAP_MS = 120_000;
import { Redis } from "ioredis";
import pg from "pg";
import { loadConfig } from "./config.js";
import { loadCredentials } from "./credentials.js";
import { enrichBalances, ratesFromBooks, seedRates } from "./enrich.js";
import { refreshFeeTable } from "./fees.js";
import { fetchLiveBalances } from "./live.js";
import { mockRawBalances } from "./mock.js";
import {
  startBalanceWsShadow,
  WS_CORE_VENUES,
  type BalanceWsHub,
} from "./wsShadow.js";

function envFeeTable(): FeeTable {
  const num = (k: string, fb: number) => {
    const v = Number(process.env[k]);
    return Number.isFinite(v) ? v : fb;
  };
  return {
    taker: {
      bybit: num("FEE_TAKER_BYBIT", DEFAULT_FEE_TABLE.taker.bybit),
      gate: num("FEE_TAKER_GATE", DEFAULT_FEE_TABLE.taker.gate),
      bingx: num("FEE_TAKER_BINGX", DEFAULT_FEE_TABLE.taker.bingx),
      okx: num("FEE_TAKER_OKX", DEFAULT_FEE_TABLE.taker.okx),
      kucoin: num("FEE_TAKER_KUCOIN", DEFAULT_FEE_TABLE.taker.kucoin),
      bitunix: num("FEE_TAKER_BITUNIX", DEFAULT_FEE_TABLE.taker.bitunix),
      coinw: num("FEE_TAKER_COINW", DEFAULT_FEE_TABLE.taker.coinw),
      phemex: num("FEE_TAKER_PHEMEX", DEFAULT_FEE_TABLE.taker.phemex),
      xt: num("FEE_TAKER_XT", DEFAULT_FEE_TABLE.taker.xt),
      blofin: num("FEE_TAKER_BLOFIN", DEFAULT_FEE_TABLE.taker.blofin),
    },
    withdraw_pct: num("FEE_WITHDRAW_PCT", DEFAULT_FEE_TABLE.withdraw_pct),
  };
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const sub = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const db = new pg.Pool({ connectionString: cfg.databaseUrl, max: 4 });

  await redis.ping();
  try {
    await db.query("SELECT 1");
  } catch (err) {
    console.warn(
      "[balance] postgres unavailable — snapshots disabled",
      err instanceof Error ? err.message : err,
    );
  }

  const health = {
    ready: false,
    lastPollAt: 0,
    mode: cfg.mode as string,
    errors: {} as Record<string, string | null>,
  };

  let wsHub: BalanceWsHub | null = null;
  let wsShadowStop: (() => void) | null = null;
  let wsShadowStatus: (() => unknown) | null = null;
  const lastRestSafety = new Map<ExchangeId, number>();
  /** WS_CORE venue stuck on REST (WS not fresh) since ts. */
  const wsDownSince = new Map<ExchangeId, number>();
  /** Already fired TG flap for this down episode. */
  const flapFired = new Set<ExchangeId>();
  const lastSources = new Map<ExchangeId, BalanceSourceTag>();
  let sourcesSnapshot: Record<string, string> = {};

  startHealthServer(cfg.healthPort, () => ({
    ...health,
    balance_sources: sourcesSnapshot,
    ws_shadow: wsShadowStatus?.() ?? { enabled: false },
  }));

  const circuit = new Map<ExchangeId, { fails: number; openUntil: number }>();

  const publishSources = async (
    sources: Map<ExchangeId, BalanceSourceTag>,
    now: number,
  ) => {
    const fields: Record<string, string> = {
      updated_at: String(now),
    };
    for (const [ex, src] of sources) fields[ex] = src;
    sourcesSnapshot = { ...fields };
    try {
      await redis.hset(RedisKeys.balanceSources, fields);
    } catch {
      /* non-fatal */
    }

    for (const ex of WS_CORE_VENUES) {
      if (!cfg.wsLive) continue;
      const src = sources.get(ex) ?? "rest";
      if (src === "ws" || src === "rest_safety") {
        wsDownSince.delete(ex);
        flapFired.delete(ex);
        continue;
      }
      // Pure REST while WS expected → flap clock
      if (!wsDownSince.has(ex)) wsDownSince.set(ex, now);
      const since = wsDownSince.get(ex)!;
      const downMs = now - since;
      if (downMs < WS_FLAP_MS || flapFired.has(ex)) continue;
      flapFired.add(ex);
      const prev = lastSources.get(ex);
      try {
        await redis.publish(
          RedisChannels.balanceSource,
          JSON.stringify({
            type: "ws_rest_flap",
            exchange: ex,
            source: src,
            down_ms: downMs,
            prev: prev ?? null,
            at: now,
          }),
        );
      } catch {
        /* ignore */
      }
    }
    for (const [ex, src] of sources) lastSources.set(ex, src);
  };

  const pollOnce = async (reason: string) => {
    console.log(`[balance] poll (${reason})`);
    const creds = await loadCredentials(db, cfg.masterKey);

    // Refresh account fee rates when keys present → parser reads Redis.
    if (creds.size > 0) {
      try {
        const { fees, live, source } = await refreshFeeTable(
          creds,
          envFeeTable(),
        );
        await redis.set(
          RedisKeys.fees,
          JSON.stringify({
            ...fees,
            source,
            live,
            updated_at: Date.now(),
          }),
        );
        console.log(
          `[fees] source=${source} live=[${live.join(",")}] taker bybit=${fees.taker.bybit} gate=${fees.taker.gate} bingx=${fees.taker.bingx} withdraw_pct=${fees.withdraw_pct}`,
        );
      } catch (err) {
        console.warn(
          "[fees] refresh failed",
          err instanceof Error ? err.message : err,
        );
      }
    }

    const rates = await ratesFromBooks(async (ex, sym) =>
      redis.get(RedisKeys.book(ex, sym)),
    );
    // merge seed for missing
    const seeded = { ...seedRates(), ...rates };
    await redis.hset(
      RedisKeys.ratesAssetUsdt,
      Object.fromEntries(
        Object.entries(seeded).map(([k, v]) => [k, String(v)]),
      ),
    );

    // persist fx cache best-effort
    try {
      for (const [asset, rate] of Object.entries(seeded)) {
        await db.query(
          `INSERT INTO fx_rates_cache (asset, usdt_rate, source, updated_at)
           VALUES ($1, $2, 'mid', now())
           ON CONFLICT (asset) DO UPDATE
             SET usdt_rate = EXCLUDED.usdt_rate,
                 source = EXCLUDED.source,
                 updated_at = now()`,
          [asset, rate],
        );
      }
    } catch {
      /* optional */
    }

    const perExchange: Record<string, ExchangeBalances> = {};
    const venueSources = new Map<ExchangeId, BalanceSourceTag>();
    let anyLive = false;
    const pollNow = Date.now();

    for (const exchange of cfg.enabledExchanges) {
      const br = circuit.get(exchange) ?? { fails: 0, openUntil: 0 };
      const now = Date.now();
      let mode: "live" | "mock" = "mock";
      /** Empty until mock/live source chosen — never invent live numbers. */
      let raw: ReturnType<typeof mockRawBalances> = [];

      const wantLive =
        cfg.mode === "live" ||
        (cfg.mode === "auto" && creds.has(exchange));

      const wsVenue =
        cfg.wsLive &&
        (WS_CORE_VENUES as string[]).includes(exchange) &&
        wsHub != null;

      // W1: trust WS when fresh; REST only as periodic safety / force.
      if (wsVenue && wsHub!.isFresh(exchange)) {
        const last = lastRestSafety.get(exchange) ?? 0;
        const safetyDue =
          reason === "force" ||
          reason === "boot" ||
          now - last >= cfg.restSnapshotMs;
        if (!safetyDue) {
          const pub = await wsHub!.publishNow(exchange);
          if (pub) {
            perExchange[exchange] = pub;
            venueSources.set(exchange, "ws");
            anyLive = true;
            health.errors[exchange] = null;
            circuit.set(exchange, br);
            continue;
          }
        }
      }

      if (wantLive && creds.has(exchange) && now >= br.openUntil) {
        try {
          raw = await fetchLiveBalances(exchange, creds.get(exchange)!);
          mode = "live";
          anyLive = true;
          br.fails = 0;
          health.errors[exchange] = null;
          if (wsVenue && wsHub) {
            const seededWs = await wsHub.applyRestSeed(exchange, raw);
            lastRestSafety.set(exchange, now);
            if (seededWs) {
              perExchange[exchange] = seededWs;
              venueSources.set(
                exchange,
                wsHub.isFresh(exchange) ? "rest_safety" : "rest",
              );
              circuit.set(exchange, br);
              continue;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          health.errors[exchange] = msg;
          br.fails += 1;
          const rateLimited = /429|1015|rate.?limit|cloudflare/i.test(msg);
          if (br.fails >= 3) {
            // Cloudflare bans need longer cool-down than flaky 5xx.
            br.openUntil = now + (rateLimited ? 300_000 : 60_000);
            console.warn(
              `[balance] circuit open ${exchange} ${rateLimited ? "300s" : "60s"}`,
            );
          }
          // Keys were present: never substitute demo fixtures as real balances.
          console.warn(`[balance] ${exchange} live failed → empty: ${msg}`);
          // If WS still fresh, prefer it over empty REST failure.
          if (wsVenue && wsHub!.isFresh(exchange)) {
            const pub = await wsHub!.publishNow(exchange);
            if (pub) {
              perExchange[exchange] = pub;
              venueSources.set(exchange, "ws");
              anyLive = true;
              circuit.set(exchange, br);
              continue;
            }
          }
          raw = [];
          mode = "live";
        }
      } else if (wantLive && creds.has(exchange) && now < br.openUntil) {
        // Circuit open: stay live/empty — do NOT fall through to mock (UI "демо").
        mode = "live";
        raw = [];
        anyLive = true;
        health.errors[exchange] =
          health.errors[exchange] ?? "circuit open — cooling down";
        if (wsVenue && wsHub!.isFresh(exchange)) {
          const pub = await wsHub!.publishNow(exchange);
          if (pub) {
            perExchange[exchange] = pub;
            venueSources.set(exchange, "ws");
            circuit.set(exchange, br);
            continue;
          }
        }
      } else if (cfg.mode === "mock") {
        raw = mockRawBalances(exchange);
        mode = "mock";
        health.errors[exchange] = null;
      } else if (cfg.mode === "auto" && !creds.has(exchange)) {
        // Explicit demo path when no keys in auto.
        raw = mockRawBalances(exchange);
        mode = "mock";
        health.errors[exchange] = "no credentials — mock demo";
      } else if (cfg.mode === "live" && !creds.has(exchange)) {
        raw = [];
        mode = "live";
        health.errors[exchange] = "no credentials — empty (live mode)";
      }

      circuit.set(exchange, br);

      const enriched = enrichBalances(exchange, raw, seeded, {
        dustUsdt: cfg.dustUsdt,
        mode,
        staleMs: cfg.staleMs,
      });
      if (mode === "live" && raw.length === 0) {
        enriched.stale = true;
      }
      const tag: BalanceSourceTag =
        mode === "mock" ? "mock" : wsVenue ? "rest" : "rest";
      (enriched as ExchangeBalances & { source?: string }).source = tag;
      venueSources.set(exchange, tag);
      perExchange[exchange] = enriched;
      await redis.set(
        RedisKeys.balances(exchange),
        JSON.stringify(enriched),
      );
    }

    await publishSources(venueSources, pollNow);

    // Fill missing exchanges with empty stale
    for (const id of EXCHANGE_IDS) {
      if (!perExchange[id]) {
        perExchange[id] = enrichBalances(id, [], seeded, {
          dustUsdt: cfg.dustUsdt,
          mode: "mock",
          staleMs: cfg.staleMs,
        });
        perExchange[id].stale = true;
      }
    }

    const takenAt = Date.now();
    let totalEquity = 0;
    let totalFree = 0;
    for (const ex of Object.values(perExchange)) {
      totalEquity += ex.equity_usdt;
      totalFree += ex.free_usdt;
      ex.stale = takenAt - ex.taken_at > cfg.staleMs;
    }

    // Runtime config from Redis (admin overrides)
    const runtime = await redis.hgetall(RedisKeys.configRuntime);
    let modeNotional: "auto" | "fixed" = cfg.referenceNotionalMode;
    let notional = cfg.referenceNotionalUsdt;
    if (runtime.reference_notional_mode) {
      try {
        const m = JSON.parse(runtime.reference_notional_mode);
        modeNotional = m === "auto" ? "auto" : "fixed";
      } catch {
        /* keep */
      }
    }
    if (runtime.reference_notional_usdt && modeNotional === "fixed") {
      try {
        notional = Number(JSON.parse(runtime.reference_notional_usdt));
      } catch {
        /* keep */
      }
    }
    if (modeNotional === "auto") {
      const frees = Object.values(perExchange)
        .map((e) => e.free_usdt)
        .filter((n) => n > 0);
      notional = frees.length
        ? Math.min(...frees)
        : cfg.referenceNotionalUsdt;
      await redis.hset(
        RedisKeys.configRuntime,
        "reference_notional_usdt",
        JSON.stringify(notional),
      );
      await redis.hset(
        RedisKeys.configRuntime,
        "reference_notional_mode",
        JSON.stringify("auto"),
      );
    }

    const aggregate: BalancesAggregate = {
      total_equity_usdt: totalEquity,
      total_free_usdt: totalFree,
      reference_notional_usdt: notional,
      reference_notional_mode: modeNotional,
      taken_at: takenAt,
      stale: Object.values(perExchange).some((e) => e.stale),
      exchanges: perExchange as BalancesAggregate["exchanges"],
    };

    await redis.set(
      RedisKeys.balancesAggregate,
      JSON.stringify(aggregate),
    );
    await redis.publish(
      RedisChannels.balances,
      JSON.stringify({ type: "balances", data: aggregate }),
    );

    // Persist aggregate + snapshots
    try {
      await db.query(
        `INSERT INTO balance_aggregates
           (total_equity_usdt, total_free_usdt, breakdown_json, taken_at, is_stale)
         VALUES ($1, $2, $3::jsonb, to_timestamp($4/1000.0), $5)`,
        [
          aggregate.total_equity_usdt,
          aggregate.total_free_usdt,
          JSON.stringify(aggregate.exchanges),
          aggregate.taken_at,
          aggregate.stale,
        ],
      );
      for (const ex of Object.values(perExchange)) {
        for (const a of ex.assets) {
          await db.query(
            `INSERT INTO balance_snapshots
               (exchange, asset, free, locked, total, usdt_rate, usdt_value, rate_source, taken_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9/1000.0))`,
            [
              ex.exchange,
              a.asset,
              a.free,
              a.locked,
              a.total,
              a.usdt_rate,
              a.usdt_value,
              a.rate_degraded ? "degraded" : "mid",
              ex.taken_at,
            ],
          );
        }
      }
    } catch (err) {
      console.warn(
        "[balance] persist failed",
        err instanceof Error ? err.message : err,
      );
    }

    health.ready = true;
    health.lastPollAt = takenAt;
    health.mode = anyLive ? "live+mock" : "mock";
    console.log(
      `[balance] equity=${totalEquity.toFixed(2)} USDT free=${totalFree.toFixed(2)} notional=${notional} (${modeNotional})`,
    );
  };

  // Force-poll + credential hot-reload (no restart required)
  await sub.subscribe(RedisChannels.balancesCmd, RedisChannels.credentials);
  sub.on("message", (ch, message) => {
    try {
      const msg = JSON.parse(message) as { type?: string };
      if (ch === RedisChannels.credentials) {
        void pollOnce("credentials");
        return;
      }
      if (msg.type === "force_poll") {
        void pollOnce("force");
      }
    } catch {
      /* ignore */
    }
  });

  const schedule = () => {
    const jitter = Math.floor(Math.random() * Math.min(2000, cfg.pollMs * 0.2));
    setTimeout(() => {
      void pollOnce("interval").finally(schedule);
    }, cfg.pollMs + jitter);
  };

  if (cfg.wsShadow) {
    wsHub = startBalanceWsShadow({
      redis,
      getCreds: () => loadCredentials(db, cfg.masterKey),
      getRates: async () => {
        const rates = await ratesFromBooks(async (ex, sym) =>
          redis.get(RedisKeys.book(ex, sym)),
        );
        return { ...seedRates(), ...rates };
      },
      dustUsdt: cfg.dustUsdt,
      liveWrite: cfg.wsLive,
    });
    wsShadowStop = wsHub.stop;
    wsShadowStatus = wsHub.status;
  } else {
    console.log("[balance-ws] off (BALANCE_WS_SHADOW/LIVE≠true)");
  }

  // Give WS a moment to auth+seed before first poll prefers it.
  if (cfg.wsLive) await new Promise((r) => setTimeout(r, 2500));

  await pollOnce("boot");
  schedule();

  const shutdown = async () => {
    console.log("[balance] shutting down");
    wsShadowStop?.();
    await sub.quit();
    await redis.quit();
    await db.end();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function startHealthServer(
  port: number,
  get: () => Record<string, unknown>,
): void {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "balance-worker" }));
      return;
    }
    if (req.url === "/readyz") {
      const s = get();
      const ready = s.ready === true;
      res.writeHead(ready ? 200 : 503, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(s));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, () => {
    console.log(`[balance] health on :${port}`);
  });
}

main().catch((err) => {
  console.error("[balance] fatal", err);
  process.exit(1);
});
