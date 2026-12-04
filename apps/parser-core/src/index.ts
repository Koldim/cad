import http from "node:http";
import {
  EXCHANGE_IDS,
  RedisChannels,
  RedisKeys,
  toBingxSymbol,
  toBybitSymbol,
  toGateSymbol,
  toOkxSymbol,
  toKucoinSymbol,
  toBitunixSymbol,
  toCoinwSymbol,
  toPhemexSymbol,
  toXtSymbol,
  toBlofinSymbol,
  topOfBookFromOrderBook,
  type ExchangeId,
  type ExchangeStatus,
  type OrderBook,
  type SpreadRow,
  type TopOfBook,
} from "@cad/shared";
import { Redis } from "ioredis";
import { BingxAdapter } from "./adapters/bingx.js";
import { BybitAdapter } from "./adapters/bybit.js";
import { GateAdapter } from "./adapters/gate.js";
import { OkxAdapter } from "./adapters/okx.js";
import { KucoinAdapter } from "./adapters/kucoin.js";
import { BitunixAdapter } from "./adapters/bitunix.js";
import { CoinwAdapter } from "./adapters/coinw.js";
import { PhemexAdapter } from "./adapters/phemex.js";
import { XtAdapter } from "./adapters/xt.js";
import { BlofinAdapter } from "./adapters/blofin.js";
import { MultiMockAdapter } from "./adapters/mock.js";
import type { ExchangeAdapter } from "./adapters/types.js";
import { loadConfig } from "./config.js";
import { bookKey, computeSpreads } from "./spreads.js";

interface HealthState {
  ready: boolean;
  exchanges: Record<string, ExchangeStatus | null>;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  redis.on("error", (err) => {
    console.error("[parser] redis error", err.message);
  });
  await redis.ping();
  console.log(
    `[parser] redis ok mode=${cfg.mode} exchanges=${cfg.enabledExchanges.join(",")} publishMinNet=${cfg.publishMinNetPct}`,
  );
  // Drop zombie spreads from prior process (in-memory knownSpreadIds was empty
  // after restart → stale index rows never got removed).
  {
    const staleIds = await redis.zrange(RedisKeys.spreadsIndex, 0, -1);
    if (staleIds.length) {
      const pipe = redis.pipeline();
      for (const id of staleIds) {
        pipe.del(RedisKeys.spread(id));
        pipe.zrem(RedisKeys.spreadsIndex, id);
      }
      await pipe.exec();
      console.log(`[parser] cleared ${staleIds.length} stale spread row(s)`);
    }
  }

  const healthState: HealthState = {
    ready: false,
    exchanges: Object.fromEntries(EXCHANGE_IDS.map((id) => [id, null])),
  };
  startHealthServer(cfg.healthPort, () => healthState);

  const books = new Map<string, OrderBook>();
  let booksDirty = false;
  const knownSpreadIds = new Set<string>();
  const adapters: ExchangeAdapter[] = [];
  /** Queued Redis book writes — declared before purge helpers. */
  const pendingBookRedis = new Map<string, OrderBook>();
  const lastPublishedTopFp = new Map<string, string>();
  const lastRedisBookFp = new Map<string, string>();

  const purgeExchangeBooks = async (exchange: ExchangeId, reason: string) => {
    const prefix = `${exchange}:`;
    const keys: string[] = [];
    for (const key of books.keys()) {
      if (key.startsWith(prefix)) keys.push(key);
    }
    if (!keys.length) return;
    for (const key of keys) {
      books.delete(key);
      pendingBookRedis.delete(key);
      lastPublishedTopFp.delete(key);
      lastRedisBookFp.delete(key);
      const symbol = key.slice(prefix.length);
      await redis.del(RedisKeys.book(exchange, symbol));
    }
    booksDirty = true;
    console.warn(
      `[parser] purged ${keys.length} ${exchange} book(s) (${reason})`,
    );
  };

  const purgeStaleBooks = async (now: number) => {
    const doomed: Array<{ key: string; exchange: ExchangeId; symbol: string }> =
      [];
    for (const [key, book] of books) {
      if (now - book.ts > cfg.staleMs) {
        doomed.push({ key, exchange: book.exchange, symbol: book.symbol });
      }
    }
    if (!doomed.length) return;
    for (const d of doomed) {
      books.delete(d.key);
      pendingBookRedis.delete(d.key);
      lastPublishedTopFp.delete(d.key);
      lastRedisBookFp.delete(d.key);
      await redis.del(RedisKeys.book(d.exchange, d.symbol));
    }
    booksDirty = true;
  };

  const writeStatus = async (status: ExchangeStatus) => {
    const prev = healthState.exchanges[status.id];
    healthState.exchanges[status.id] = status;
    const onlineish = Object.values(healthState.exchanges).some(
      (s) => s && (s.health === "online" || s.health === "degraded"),
    );
    healthState.ready = onlineish;
    // Drop frozen books as soon as a venue leaves a healthy feed.
    if (
      status.health === "reconnecting" ||
      status.health === "down" ||
      status.health === "degraded"
    ) {
      const wasLive = prev?.health === "online";
      if (wasLive || status.health !== "degraded") {
        await purgeExchangeBooks(status.id, status.health);
      }
    }
    await redis.hset(RedisKeys.exchangeStatus(status.id), {
      id: status.id,
      health: status.health,
      ping_ms: status.ping_ms == null ? "" : String(status.ping_ms),
      last_tick_at:
        status.last_tick_at == null ? "" : String(status.last_tick_at),
      last_error: status.last_error ?? "",
      mode: status.mode ?? "",
    });
    await redis.publish(
      RedisChannels.status,
      JSON.stringify({ type: "exchange", data: status }),
    );
  };

  const writeHeartbeat = async (exchange: ExchangeId) => {
    await redis.set(
      RedisKeys.exchangeHeartbeat(exchange),
      String(Date.now()),
    );
  };

  /**
   * In-memory books update on every WS delta (spreads stay accurate).
   * Redis SET + pub/sub are coalesced: flush ≤ BOOK_FLUSH_MS, publish only
   * when top bid/ask changes. Without this, 5×51×orderbook storms Redis/gateway
   * (~6k ops/s) and the operator UI starves — worse at 14 venues.
   */
  const BOOK_FLUSH_MS = Math.max(
    50,
    Number(process.env.BOOK_FLUSH_MS ?? 200),
  );
  const BOOK_REDIS_DEPTH = Math.max(
    1,
    Math.min(50, Number(process.env.BOOK_REDIS_DEPTH ?? 10)),
  );

  const writeBook = (book: OrderBook) => {
    const key = bookKey(book.exchange, book.symbol);
    books.set(key, book);
    booksDirty = true;
    pendingBookRedis.set(key, book);
  };

  const flushBooksToRedis = async () => {
    if (!pendingBookRedis.size) return;
    const batch = [...pendingBookRedis.entries()];
    pendingBookRedis.clear();
    const pipe = redis.pipeline();
    let sets = 0;
    const pubs: TopOfBook[] = [];
    for (const [key, book] of batch) {
      const top = topOfBookFromOrderBook(book);
      if (!top) continue;
      const payload = JSON.stringify({
        ...top,
        bids: book.bids.slice(0, BOOK_REDIS_DEPTH),
        asks: book.asks.slice(0, BOOK_REDIS_DEPTH),
      });
      if (lastRedisBookFp.get(key) !== payload) {
        lastRedisBookFp.set(key, payload);
        pipe.set(RedisKeys.book(book.exchange, book.symbol), payload);
        sets += 1;
      }
      const fp = `${top.bid}:${top.ask}`;
      if (lastPublishedTopFp.get(key) !== fp) {
        lastPublishedTopFp.set(key, fp);
        pubs.push(top);
      }
    }
    if (sets > 0) await pipe.exec();
    if (!pubs.length) return;
    // One pub/sub message per flush (gateway fans out quotes).
    await redis.publish(
      RedisChannels.books,
      JSON.stringify({ type: "books", data: pubs }),
    );
  };
  setInterval(() => {
    void flushBooksToRedis().catch((err) =>
      console.error("[parser] book flush", err instanceof Error ? err.message : err),
    );
  }, BOOK_FLUSH_MS);

  let lastSpreadsPubFp = "";
  const publishSpreads = async (spreads: SpreadRow[]) => {
    // Keep near-miss / quiet-market rows so 10 venues stay visible on the board;
    // cap by interest so Redis/UI do not explode (N×(N−1)×symbols).
    // Prefer higher interest, but keep a per-venue floor so fee-heavier
    // venues (e.g. XT 20 bps) are not wiped by the global top-N cut.
    const filtered = spreads
      .filter((s) => s.net_pct + 1e-12 >= cfg.publishMinNetPct)
      .sort((a, b) => b.interest - a.interest);
    const perVenueCap = 80;
    const venueHits = new Map<string, number>();
    const diverse: typeof filtered = [];
    const rest: typeof filtered = [];
    for (const s of filtered) {
      const bk = s.buy_exchange;
      const sk = s.sell_exchange;
      const bN = venueHits.get(bk) ?? 0;
      const sN = venueHits.get(sk) ?? 0;
      if (bN < perVenueCap || sN < perVenueCap) {
        diverse.push(s);
        venueHits.set(bk, bN + 1);
        venueHits.set(sk, sN + 1);
      } else {
        rest.push(s);
      }
    }
    const ranked = [...diverse, ...rest].slice(0, 800);
    const publishable = ranked;
    const nextIds = new Set(publishable.map((s) => s.id));
    // Reconcile against Redis index — in-memory knownSpreadIds alone leaves
    // zombie rows after restart (quiet market → nothing new published → stale board).
    const indexed = await redis.zrange(RedisKeys.spreadsIndex, 0, -1);
    const pipe = redis.pipeline();
    for (const s of publishable) {
      pipe.set(RedisKeys.spread(s.id), JSON.stringify(s), "EX", 120);
      pipe.zadd(RedisKeys.spreadsIndex, s.interest, s.id);
    }
    for (const id of indexed) {
      if (!nextIds.has(id)) {
        pipe.del(RedisKeys.spread(id));
        pipe.zrem(RedisKeys.spreadsIndex, id);
      }
    }
    for (const id of knownSpreadIds) {
      if (!nextIds.has(id) && !indexed.includes(id)) {
        pipe.del(RedisKeys.spread(id));
        pipe.zrem(RedisKeys.spreadsIndex, id);
      }
    }
    await pipe.exec();
    knownSpreadIds.clear();
    for (const id of nextIds) knownSpreadIds.add(id);
    // Skip identical board snapshots (gateway was re-upserting ~800 rows/tick).
    const fp = publishable
      .slice(0, 80)
      .map((s) => `${s.id}:${s.net_pct.toFixed(4)}`)
      .join("|");
    if (fp === lastSpreadsPubFp) return;
    lastSpreadsPubFp = fp;
    await redis.publish(
      RedisChannels.spreads,
      JSON.stringify({ type: "spreads", data: publishable }),
    );
  };

  let liveNotional = cfg.referenceNotionalUsdt;
  let liveFees = cfg.fees;

  const refreshRuntime = async () => {
    try {
      const runtime = await redis.hgetall(RedisKeys.configRuntime);
      if (runtime.reference_notional_usdt != null) {
        const n = Number(JSON.parse(runtime.reference_notional_usdt));
        if (Number.isFinite(n) && n > 0) liveNotional = n;
      }
      const feesRaw = await redis.get(RedisKeys.fees);
      if (feesRaw) {
        const parsed = JSON.parse(feesRaw) as {
          taker?: Partial<Record<string, number>>;
          withdraw_pct?: number;
        };
        liveFees = {
          taker: {
            bybit: Number(parsed.taker?.bybit ?? cfg.fees.taker.bybit),
            gate: Number(parsed.taker?.gate ?? cfg.fees.taker.gate),
            bingx: Number(parsed.taker?.bingx ?? cfg.fees.taker.bingx),
            okx: Number(parsed.taker?.okx ?? cfg.fees.taker.okx),
            kucoin: Number(parsed.taker?.kucoin ?? cfg.fees.taker.kucoin),
            bitunix: Number(parsed.taker?.bitunix ?? cfg.fees.taker.bitunix),
            coinw: Number(parsed.taker?.coinw ?? cfg.fees.taker.coinw),
            phemex: Number(parsed.taker?.phemex ?? cfg.fees.taker.phemex),
            xt: Number(parsed.taker?.xt ?? cfg.fees.taker.xt),
            blofin: Number(parsed.taker?.blofin ?? cfg.fees.taker.blofin),
          },
          withdraw_pct: Number(
            parsed.withdraw_pct ?? cfg.fees.withdraw_pct,
          ),
        };
      }
    } catch {
      /* keep last */
    }
  };
  void refreshRuntime();
  setInterval(() => void refreshRuntime(), 2000);

  setInterval(() => {
    void (async () => {
      await purgeStaleBooks(Date.now());
      if (!booksDirty) return;
      booksDirty = false;
      const spreads = computeSpreads(books, {
        notionalUsdt: liveNotional,
        fees: liveFees,
        staleMs: cfg.staleMs,
        // Board visibility floor (not arm threshold). Must follow publishMin
        // so quiet-market / multi-venue near-misses are not dropped at compute.
        minNetPct: cfg.publishMinNetPct,
        exchanges: cfg.enabledExchanges,
      });
      await publishSpreads(spreads);
    })();
  }, cfg.spreadRecomputeMs);

  const common = {
    heartbeatMs: cfg.heartbeatMs,
    staleMs: cfg.staleMs,
    onBook: writeBook,
    onStatus: writeStatus,
    onHeartbeat: writeHeartbeat,
  };

  const startMock = (reason: string) => {
    console.warn(`[parser] multi-mock feed: ${reason}`);
    const mock = new MultiMockAdapter({
      exchanges: cfg.enabledExchanges,
      symbols: cfg.symbols,
      ...common,
    });
    mock.start();
    adapters.push(mock);
  };

  if (cfg.mode === "mock") {
    startMock("PARSER_MODE=mock");
  } else {
    if (cfg.enabledExchanges.includes("bybit")) {
      const a = new BybitAdapter({
        url: cfg.bybitWsUrl,
        symbols: cfg.symbols.map(toBybitSymbol),
        depth: cfg.orderbookDepth,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("gate")) {
      const a = new GateAdapter({
        url: cfg.gateWsUrl,
        symbols: cfg.symbols.map(toGateSymbol),
        depth: cfg.orderbookDepth,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("bingx")) {
      const a = new BingxAdapter({
        url: cfg.bingxWsUrl,
        symbols: cfg.symbols.map(toBingxSymbol),
        depth: cfg.orderbookDepth,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("okx")) {
      const a = new OkxAdapter({
        url: cfg.okxWsUrl,
        symbols: cfg.symbols.map(toOkxSymbol),
        depth: cfg.orderbookDepth,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("kucoin")) {
      const a = new KucoinAdapter({
        restBase: cfg.kucoinRestUrl,
        symbols: cfg.symbols.map(toKucoinSymbol),
        depth: cfg.orderbookDepth,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("bitunix")) {
      const a = new BitunixAdapter({
        restBase: cfg.bitunixRestUrl,
        symbols: cfg.symbols.map(toBitunixSymbol),
        depth: cfg.orderbookDepth,
        pollMs: 500,
        concurrency: 5,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("coinw")) {
      const a = new CoinwAdapter({
        restBase: cfg.coinwRestUrl,
        symbols: cfg.symbols.map(toCoinwSymbol),
        depth: cfg.orderbookDepth,
        pollMs: 500,
        concurrency: 5,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("phemex")) {
      // Cloudflare HTML 403 on tight bursts from VPS — stay gentle (env override).
      const pollMs = Number(process.env.PHEMEX_POLL_MS ?? 5000);
      const concurrency = Number(process.env.PHEMEX_CONCURRENCY ?? 1);
      const a = new PhemexAdapter({
        restBase: cfg.phemexRestUrl,
        symbols: cfg.symbols.map(toPhemexSymbol),
        depth: cfg.orderbookDepth,
        pollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5000,
        concurrency:
          Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 1,
        ...common,
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("xt")) {
      // WAF HTML / truncated JSON on VPS bursts (~50×@500ms×5) — stay gentle.
      const pollMsRaw = Number(process.env.XT_POLL_MS ?? 5000);
      const concurrency = Number(process.env.XT_CONCURRENCY ?? 1);
      const pollMs =
        Number.isFinite(pollMsRaw) && pollMsRaw > 0 ? pollMsRaw : 5000;
      const a = new XtAdapter({
        restBase: cfg.xtRestUrl,
        symbols: cfg.symbols.map(toXtSymbol),
        depth: cfg.orderbookDepth,
        pollMs,
        concurrency:
          Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 1,
        // Full universe walk can take >15s; don't flap degraded mid-cycle.
        ...common,
        staleMs: Math.max(cfg.staleMs, pollMs * 3, 45_000),
      });
      a.start();
      adapters.push(a);
    }
    if (cfg.enabledExchanges.includes("blofin")) {
      // Cloudflare (1015/429) bans VPS bursts; stay well under Bitunix/CoinW cadence.
      const pollMs = Number(process.env.BLOFIN_POLL_MS ?? 15_000);
      const concurrency = Number(process.env.BLOFIN_CONCURRENCY ?? 1);
      const a = new BlofinAdapter({
        restBase: cfg.blofinRestUrl,
        symbols: cfg.symbols.map(toBlofinSymbol),
        depth: cfg.orderbookDepth,
        pollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 15_000,
        concurrency:
          Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 1,
        ...common,
      });
      a.start();
      adapters.push(a);
    }

    if (cfg.mode === "auto") {
      setTimeout(() => {
        const anyOnline = Object.values(healthState.exchanges).some(
          (s) => s?.health === "online",
        );
        if (!anyOnline) {
          console.warn(
            "[parser] no exchange online in time — falling back to multi-mock",
          );
          for (const a of adapters) a.stop();
          adapters.length = 0;
          startMock("no live exchange online (auto)");
        }
      }, 10_000);
    }
  }

  const shutdown = async () => {
    console.log("[parser] shutting down");
    for (const a of adapters) a.stop();
    for (const id of cfg.enabledExchanges) {
      await writeStatus({
        id,
        health: "down",
        ping_ms: null,
        last_tick_at: healthState.exchanges[id]?.last_tick_at ?? null,
        last_error: "draining",
        mode: healthState.exchanges[id]?.mode,
      });
    }
    await redis.quit();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function startHealthServer(port: number, getState: () => HealthState): void {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "parser-core" }));
      return;
    }
    if (req.url === "/readyz") {
      const s = getState();
      res.writeHead(s.ready ? 200 : 503, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(s));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, () => {
    console.log(`[parser] health on :${port}`);
  });
}

main().catch((err) => {
  console.error("[parser] fatal", err);
  process.exit(1);
});
