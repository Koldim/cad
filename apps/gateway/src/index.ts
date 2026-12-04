import {
  CHAIN_IDS,
  EXCHANGE_IDS,
  RedisChannels,
  RedisKeys,
  emptyBalancesPlaceholder,
  emptyPnlSummary,
  quoteId,
  walletKey,
  type BalancesAggregate,
  type DeltaOp,
  type ExchangeId,
  type ExchangeStatus,
  type ExecutedTrade,
  type GasRow,
  type QuoteRow,
  type SnapshotMessage,
  type SpreadRow,
  type TopOfBook,
  type WalletAssetStatus,
  type WsClientMessage,
  type WsServerMessage,
} from "@cad/shared";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { Redis } from "ioredis";
import type { WebSocket, RawData } from "ws";
import {
  registerAdminRoutes,
  syncRuntimeConfig,
} from "./admin.js";
import { startCircuitBreakerLoop } from "./circuitBreaker.js";
import { recordHealthTransition } from "./healthEvents.js";
import {
  COOKIE,
  readSessionToken,
  registerAuthRoutes,
  registerUserAdminRoutes,
  resolveSession,
  seedUsers,
} from "./auth.js";
import { registerAnalyticsRoutes } from "./analyticsRoutes.js";
import { registerAutopilotRoutes } from "./autopilotRoutes.js";
import { startAutopilotTicker } from "./autopilotTick.js";
import { registerOutcomesRoutes } from "./outcomesRoutes.js";
import { loadConfig } from "./config.js";
import { closePool, getPool } from "./db.js";
import { EpisodeTracker } from "./episodeTracker.js";
import { registerOperatorRoutes } from "./operator.js";
import { registerSpreadQuoteRoutes } from "./spreadsQuote.js";
import {
  registerRoundRoutes,
  resumeLiveRounds,
  resumePaperRounds,
} from "./rounds.js";
import { RoundMatcher } from "./roundMatcher.js";
import {
  computePnlSummary,
  loadActiveTrade,
  readAggregate,
  registerTradeRoutes,
} from "./trades.js";

interface ClientState {
  socket: WebSocket;
  lastSeq: number;
  userId: string;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const db = getPool(cfg.databaseUrl);
  await db.query("SELECT 1");

  await seedUsers(db, {
    adminLogin: cfg.seedAdminLogin,
    adminPassword: cfg.seedAdminPassword,
    operatorLogin: cfg.seedOperatorLogin,
    operatorPassword: cfg.seedOperatorPassword,
  });

  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const sub = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  await redis.ping();
  await syncRuntimeConfig(db, redis);

  let seq = 0;
  const quotes = new Map<string, QuoteRow>();
  const exchanges = new Map<string, ExchangeStatus>();
  const spreads = new Map<string, SpreadRow>();
  const gasState = new Map<string, GasRow>();
  const walletState = new Map<string, WalletAssetStatus>();
  let balancesState = emptyBalancesPlaceholder(
    cfg.referenceNotionalUsdt,
    cfg.referenceNotionalMode,
  );
  const ring: WsServerMessage[] = [];
  const RING_MAX = 500;
  const clients = new Set<ClientState>();
  const pendingOps: DeltaOp[] = [];

  const nextSeq = () => ++seq;
  const pushRing = (msg: WsServerMessage) => {
    ring.push(msg);
    if (ring.length > RING_MAX) ring.shift();
  };

  const parseStatus = (hash: Record<string, string>): ExchangeStatus | null => {
    if (!hash.id) return null;
    return {
      id: hash.id as ExchangeId,
      health: (hash.health as ExchangeStatus["health"]) || "down",
      ping_ms: hash.ping_ms ? Number(hash.ping_ms) : null,
      last_tick_at: hash.last_tick_at ? Number(hash.last_tick_at) : null,
      last_error: hash.last_error || null,
      mode: hash.mode === "mock" || hash.mode === "live" ? hash.mode : undefined,
    };
  };

  const ensureExchangePlaceholders = () => {
    for (const id of EXCHANGE_IDS) {
      if (!exchanges.has(id)) {
        exchanges.set(id, {
          id,
          health: "down",
          ping_ms: null,
          last_tick_at: null,
          last_error: "ожидание parser",
        });
      }
    }
  };

  const loadSnapshotFromRedis = async (): Promise<SnapshotMessage> => {
    for (const id of EXCHANGE_IDS) {
      const statusHash = await redis.hgetall(RedisKeys.exchangeStatus(id));
      const status = parseStatus(statusHash);
      if (status) exchanges.set(id, status);
    }
    ensureExchangePlaceholders();

    const bookKeys = await redis.keys("book:*");
    for (const key of bookKeys) {
      const raw = await redis.get(key);
      if (!raw) continue;
      try {
        const book = JSON.parse(raw) as TopOfBook;
        const id = quoteId(book.exchange, book.symbol);
        quotes.set(id, {
          id,
          exchange: book.exchange,
          symbol: book.symbol,
          bid: book.bid,
          ask: book.ask,
          mid: (book.bid + book.ask) / 2,
          ts: book.ts,
        });
      } catch {
        /* ignore */
      }
    }

    const spreadIds = await redis.zrevrange(RedisKeys.spreadsIndex, 0, 99);
    for (const id of spreadIds) {
      const raw = await redis.get(RedisKeys.spread(id));
      if (!raw) continue;
      try {
        const row = JSON.parse(raw) as SpreadRow;
        spreads.set(row.id, row);
      } catch {
        /* ignore */
      }
    }

    const runtime = await redis.hgetall(RedisKeys.configRuntime);
    const notional =
      runtime.reference_notional_usdt != null
        ? Number(JSON.parse(runtime.reference_notional_usdt))
        : cfg.referenceNotionalUsdt;
    const modeRaw =
      runtime.reference_notional_mode != null
        ? JSON.parse(runtime.reference_notional_mode)
        : cfg.referenceNotionalMode;
    const mode = modeRaw === "auto" ? "auto" : "fixed";

    const balRaw = await redis.get(RedisKeys.balancesAggregate);
    if (balRaw) {
      try {
        balancesState = JSON.parse(balRaw) as BalancesAggregate;
      } catch {
        balancesState = emptyBalancesPlaceholder(notional, mode);
      }
    } else {
      balancesState = emptyBalancesPlaceholder(notional, mode);
    }
    // Keep notional mode from runtime/admin even if aggregate older
    balancesState.reference_notional_usdt =
      balancesState.reference_notional_usdt || notional;
    balancesState.reference_notional_mode = mode;

    for (const chain of CHAIN_IDS) {
      const raw = await redis.get(RedisKeys.gas(chain));
      if (!raw) continue;
      try {
        const row = JSON.parse(raw) as GasRow;
        gasState.set(row.chain, row);
      } catch {
        /* ignore */
      }
    }

    const walletIds = await redis.lrange(RedisKeys.walletIndex, 0, -1);
    for (const id of walletIds) {
      const [exchange, asset] = id.split(":");
      if (!exchange || !asset) continue;
      const raw = await redis.get(RedisKeys.wallet(exchange, asset));
      if (!raw) continue;
      try {
        const row = JSON.parse(raw) as WalletAssetStatus;
        walletState.set(walletKey(row.exchange, row.asset), row);
      } catch {
        /* ignore */
      }
    }

    const base: SnapshotMessage = {
      type: "snapshot",
      seq: nextSeq(),
      server_time: Date.now(),
      exchanges: EXCHANGE_IDS.map((id) => exchanges.get(id)!),
      quotes: [...quotes.values()].sort((a, b) => {
        const s = a.symbol.localeCompare(b.symbol);
        return s !== 0 ? s : a.exchange.localeCompare(b.exchange);
      }),
      gas: CHAIN_IDS.map((id) => gasState.get(id)).filter(
        (g): g is GasRow => !!g,
      ),
      wallets: [...walletState.values()],
      spreads: [...spreads.values()].sort((a, b) => b.interest - a.interest),
      balances: balancesState,
      pnl_today_usdt: 0,
      active_trade: null,
      pnl: emptyPnlSummary(),
    };
    return base;
  };

  const enrichSnapshotForUser = async (
    snap: SnapshotMessage,
    userId: string,
    timezone: string,
  ): Promise<SnapshotMessage> => {
    const [active, pnl] = await Promise.all([
      loadActiveTrade(db, userId),
      computePnlSummary(db, userId, timezone),
    ]);
    return {
      ...snap,
      active_trade: active,
      pnl,
      pnl_today_usdt: pnl.day_usdt,
    };
  };

  const send = (client: ClientState, msg: WsServerMessage) => {
    if (client.socket.readyState !== 1) return;
    if ("seq" in msg) client.lastSeq = msg.seq;
    client.socket.send(JSON.stringify(msg));
  };

  const broadcastDelta = (ops: DeltaOp[]) => {
    if (!ops.length) return;
    const msg: WsServerMessage = { type: "delta", seq: nextSeq(), ops };
    pushRing(msg);
    for (const c of clients) send(c, msg);
  };

  const sendDeltaToUser = (userId: string, ops: DeltaOp[]) => {
    if (!ops.length) return;
    const msg: WsServerMessage = { type: "delta", seq: nextSeq(), ops };
    // User-scoped — do not put personal trade/pnl into shared resume ring
    for (const c of clients) {
      if (c.userId === userId) send(c, msg);
    }
  };

  setInterval(() => {
    if (!pendingOps.length) return;
    const ops = pendingOps.splice(0, pendingOps.length);
    const map = new Map<string, DeltaOp>();
    for (const op of ops) {
      map.set(`${op.entity}:${op.id}:${op.op}`, op);
    }
    broadcastDelta([...map.values()]);
  }, cfg.pushIntervalMs);

  await sub.subscribe(
    RedisChannels.status,
    RedisChannels.books,
    RedisChannels.spreads,
    RedisChannels.balances,
    RedisChannels.trades,
    RedisChannels.gas,
    RedisChannels.wallet,
    RedisChannels.balanceSource,
  );

  sub.on("message", (channel, message) => {
    try {
      if (channel === RedisChannels.balanceSource) {
        const flap = JSON.parse(message) as {
          type?: string;
          exchange?: string;
          source?: string;
          down_ms?: number;
        };
        if (flap.type === "ws_rest_flap" && flap.exchange) {
          const mins = Math.round((flap.down_ms ?? 0) / 60_000);
          void import("./telegramOps.js")
            .then(({ notifyMidas2P1 }) =>
              notifyMidas2P1({
                redis,
                title: `balance ${flap.exchange} WS→REST`,
                detail: `source=${flap.source ?? "rest"} · down ≥${Math.max(2, mins)}м · safety poll only`,
                dedupeKey: `bal_src:${flap.exchange}`,
                dedupeSec: 30 * 60,
              }),
            )
            .catch(() => undefined);
        }
        return;
      }
      if (channel === RedisChannels.wallet) {
        const parsed = JSON.parse(message) as {
          type: string;
          replace?: boolean;
          data: WalletAssetStatus[] | WalletAssetStatus;
        };
        const list = Array.isArray(parsed.data)
          ? parsed.data
          : [parsed.data];
        if (parsed.replace) {
          const next = new Map<string, WalletAssetStatus>();
          for (const row of list) {
            if (!row?.exchange || !row?.asset) continue;
            next.set(walletKey(row.exchange, row.asset), row);
          }
          for (const id of walletState.keys()) {
            if (!next.has(id)) {
              walletState.delete(id);
              pendingOps.push({ op: "remove", entity: "wallet", id });
            }
          }
          for (const [id, row] of next) {
            walletState.set(id, row);
            pendingOps.push({
              op: "upsert",
              entity: "wallet",
              id,
              data: row,
            });
          }
          return;
        }
        for (const row of list) {
          if (!row?.exchange || !row?.asset) continue;
          const id = walletKey(row.exchange, row.asset);
          walletState.set(id, row);
          pendingOps.push({
            op: "upsert",
            entity: "wallet",
            id,
            data: row,
          });
        }
        return;
      }
      if (channel === RedisChannels.gas) {
        const parsed = JSON.parse(message) as {
          type: string;
          data: GasRow[] | GasRow;
        };
        const list = Array.isArray(parsed.data)
          ? parsed.data
          : [parsed.data];
        for (const row of list) {
          if (!row?.chain) continue;
          gasState.set(row.chain, row);
          pendingOps.push({
            op: "upsert",
            entity: "gas",
            id: row.chain,
            data: row,
          });
        }
        return;
      }
      if (channel === RedisChannels.trades) {
        const parsed = JSON.parse(message) as {
          type: string;
          user_id?: string;
          data?: ExecutedTrade;
        };
        const uid = parsed.user_id;
        if (!uid) return;
        if (parsed.type === "trade" && parsed.data) {
          sendDeltaToUser(uid, [
            {
              op: "upsert",
              entity: "trade",
              id: parsed.data.id,
              data: parsed.data,
            },
          ]);
        } else if (parsed.type === "trade_clear") {
          sendDeltaToUser(uid, [
            { op: "remove", entity: "trade", id: "active" },
          ]);
        } else if (parsed.type === "trade_ended" && parsed.data) {
          void (async () => {
            const { rows } = await db.query<{ timezone: string }>(
              `SELECT timezone FROM users WHERE id = $1`,
              [uid],
            );
            const tz = rows[0]?.timezone || "Asia/Ho_Chi_Minh";
            const pnl = await computePnlSummary(db, uid, tz);
            // Final upsert first (summary / wizard), then clear active slot.
            sendDeltaToUser(uid, [
              {
                op: "upsert",
                entity: "trade",
                id: parsed.data!.id,
                data: parsed.data!,
              },
            ]);
            sendDeltaToUser(uid, [
              { op: "remove", entity: "trade", id: parsed.data!.id },
              { op: "upsert", entity: "pnl", id: "summary", data: pnl },
            ]);
          })();
        }
        return;
      }

      const parsed = JSON.parse(message) as {
        type: string;
        data: ExchangeStatus | TopOfBook | SpreadRow[] | BalancesAggregate;
      };
      if (parsed.type === "exchange") {
        const st = parsed.data as ExchangeStatus;
        const prevHealth = exchanges.get(st.id)?.health;
        exchanges.set(st.id, st);
        void recordHealthTransition(db, st);
        if (prevHealth && prevHealth !== st.health) {
          void import("./telegramOps.js")
            .then(({ notifyVenueFlapP1 }) =>
              notifyVenueFlapP1({ redis, prev: prevHealth, st }),
            )
            .catch(() => {
              /* telegram optional */
            });
        }
        pendingOps.push({
          op: "upsert",
          entity: "exchange",
          id: st.id,
          data: st,
        });
      } else if (parsed.type === "book" || parsed.type === "books") {
        const list = (
          Array.isArray(parsed.data) ? parsed.data : [parsed.data]
        ) as TopOfBook[];
        for (const book of list) {
          if (!book?.exchange || !book?.symbol) continue;
          const id = quoteId(book.exchange, book.symbol);
          const row: QuoteRow = {
            id,
            exchange: book.exchange,
            symbol: book.symbol,
            bid: book.bid,
            ask: book.ask,
            mid: (book.bid + book.ask) / 2,
            ts: book.ts,
          };
          quotes.set(id, row);
          pendingOps.push({ op: "upsert", entity: "quote", id, data: row });
        }
      } else if (parsed.type === "spreads") {
        const list = parsed.data as SpreadRow[];
        const next = new Set(list.map((s) => s.id));
        for (const id of spreads.keys()) {
          if (!next.has(id)) {
            spreads.delete(id);
            pendingOps.push({ op: "remove", entity: "spread", id });
          }
        }
        for (const row of list) {
          spreads.set(row.id, row);
          pendingOps.push({
            op: "upsert",
            entity: "spread",
            id: row.id,
            data: row,
          });
        }
      } else if (parsed.type === "balances") {
        const agg = parsed.data as BalancesAggregate;
        balancesState = agg;
        pendingOps.push({
          op: "upsert",
          entity: "balances",
          id: "aggregate",
          data: agg,
        });
      }
    } catch (err) {
      console.error("[gateway] pubsub parse", err);
    }
  });

  const app = Fastify({ logger: true });
  await app.register(cors, {
    origin: cfg.corsOrigin,
    credentials: true,
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
  });
  await app.register(websocket);

  let episodeTrackerRef: EpisodeTracker | null = null;

  app.get("/healthz", async () => ({ ok: true, service: "gateway" }));
  app.get("/readyz", async () => ({
    ready: true,
    clients: clients.size,
    quotes: quotes.size,
    spreads: spreads.size,
    analytics_open: episodeTrackerRef?.openCount() ?? 0,
  }));

  await app.register(async (scoped) => {
    await scoped.register(rateLimit, {
      max: 12,
      timeWindow: "1 minute",
      errorResponseBuilder: () => ({
        statusCode: 429,
        error: "Слишком много попыток. Подождите минуту.",
      }),
    });
    await registerAuthRoutes(scoped, db);
  });

  await registerAdminRoutes(app, db, redis, cfg.masterKey);
  await registerUserAdminRoutes(app, db);
  await registerOperatorRoutes(app, db);
  await registerTradeRoutes(app, db, redis);
  await registerRoundRoutes(app, db, redis, cfg.masterKey);
  registerSpreadQuoteRoutes(app, redis);
  void resumePaperRounds(db, redis);
  void resumeLiveRounds(db, redis, cfg.masterKey);
  void import("./withdrawAllowlist.js")
    .then(({ seedWithdrawAllowlistFromCompleted }) =>
      seedWithdrawAllowlistFromCompleted(db),
    )
    .then((n) => {
      if (n > 0) console.log(`[gateway] withdraw allowlist seeded: ${n}`);
    })
    .catch((err) =>
      console.warn("[gateway] withdraw allowlist seed failed", err),
    );

  const episodeTracker = new EpisodeTracker(
    db,
    redis,
    () => spreads,
    () => walletState,
    () => exchanges,
  );
  episodeTrackerRef = episodeTracker;

  /** Current aggregate from Redis/memory — no exchange force-poll (for Operator Shell). */
  app.get("/api/balances", async (req, reply) => {
    const token = readSessionToken(req);
    const user = await resolveSession(db, token);
    if (!user) {
      return reply
        .code(401)
        .send({ error: "unauthorized", message: "Требуется вход" });
    }
    const fromRedis = await readAggregate(redis);
    const agg = fromRedis ?? balancesState;
    return agg ?? emptyBalancesPlaceholder(
      cfg.referenceNotionalUsdt,
      cfg.referenceNotionalMode,
    );
  });

  app.post(
    "/api/balances/refresh",
    {
      config: {
        rateLimit: {
          max: 6,
          timeWindow: "1 minute",
        },
      },
    },
    async (req, reply) => {
      const token = readSessionToken(req);
      const user = await resolveSession(db, token);
      if (!user) {
        return reply
          .code(401)
          .send({ error: "unauthorized", message: "Требуется вход" });
      }
      const prev = await readAggregate(redis);
      const prevTaken = prev?.taken_at ?? 0;
      await redis.publish(
        RedisChannels.balancesCmd,
        JSON.stringify({ type: "force_poll", by: user.id }),
      );
      // Wait for balance-worker to publish a fresher aggregate (same as trade path).
      let balances = prev;
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const next = await readAggregate(redis);
        if (next && next.taken_at > prevTaken) {
          balances = next;
          break;
        }
        if (i === 11) balances = next ?? prev;
      }
      return {
        ok: true,
        message: "балансы обновлены",
        balances: balances ?? null,
        taken_at: balances?.taken_at ?? null,
      };
    },
  );

  // Protect REST except health/auth login
  app.addHook("preHandler", async (req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    if (
      path === "/healthz" ||
      path === "/readyz" ||
      path === "/api/auth/login" ||
      path === cfg.wsPath
    ) {
      return;
    }
    if (path.startsWith("/api/")) {
      const token = readSessionToken(req);
      const user = await resolveSession(db, token);
      if (!user) {
        return reply
          .code(401)
          .send({ error: "unauthorized", message: "Требуется вход" });
      }
      req.user = user;
    }
  });

  registerAnalyticsRoutes(app, db, redis, episodeTracker);
  registerAutopilotRoutes(app, db, redis);
  startAutopilotTicker(db, redis, cfg.masterKey, 1_000);
  registerOutcomesRoutes(app, db);
  const { startTelegramOpsLoop } = await import("./telegramOps.js");
  startTelegramOpsLoop(db, redis, cfg.masterKey);
  const { startTelegramInboundLoop } = await import("./telegramInbound.js");
  startTelegramInboundLoop({
    db,
    redis,
    masterKey: cfg.masterKey,
    syncRuntime: () => syncRuntimeConfig(db, redis),
  });

  app.get(cfg.wsPath, { websocket: true }, async (socket, req) => {
    const q = (req.query ?? {}) as { access_token?: string };
    const token = readSessionToken(req) ?? q.access_token;
    const user = await resolveSession(db, token);
    if (!user) {
      socket.send(
        JSON.stringify({
          type: "error",
          error: "unauthorized",
          message: "Требуется вход",
        }),
      );
      socket.close(4401, "unauthorized");
      return;
    }

    const client: ClientState = { socket, lastSeq: 0, userId: user.id };
    clients.add(client);
    console.log(`[gateway] client ${user.email} connected (${clients.size})`);

    void loadSnapshotFromRedis()
      .then((snap) => enrichSnapshotForUser(snap, user.id, user.timezone))
      .then((snap) => {
        pushRing({
          ...snap,
          active_trade: null,
          pnl: emptyPnlSummary(),
          pnl_today_usdt: 0,
        });
        send(client, snap);
      });

    socket.on("message", (buf: RawData) => {
      let msg: WsClientMessage;
      try {
        msg = JSON.parse(buf.toString()) as WsClientMessage;
      } catch {
        return;
      }
      if (msg.type === "ping" || msg.type === "pong") {
        const pingId =
          typeof (msg as { id?: unknown }).id === "number"
            ? (msg as { id: number }).id
            : undefined;
        send(client, {
          type: "pong",
          server_time: Date.now(),
          ...(pingId != null ? { ping_id: pingId } : {}),
        });
        return;
      }
      // subscribe no longer emits pong — avoids false clock skew from unmatched RTT
      if (msg.type === "resume") {
        const last = msg.last_seq;
        const buffered = ring.filter(
          (m) => "seq" in m && m.seq > last,
        ) as Array<Extract<WsServerMessage, { seq: number }>>;
        const gap =
          buffered.length === 0 ||
          (buffered[0] && buffered[0].seq > last + 1);
        if (gap) {
          void loadSnapshotFromRedis()
            .then((snap) =>
              enrichSnapshotForUser(snap, user.id, user.timezone),
            )
            .then((snap) => send(client, snap));
        } else {
          for (const m of buffered) send(client, m);
          // Re-attach personal trade/pnl after shared resume
          void Promise.all([
            loadActiveTrade(db, user.id),
            computePnlSummary(db, user.id, user.timezone),
          ]).then(([active, pnl]) => {
            const ops: DeltaOp[] = [
              { op: "upsert", entity: "pnl", id: "summary", data: pnl },
            ];
            if (active) {
              ops.push({
                op: "upsert",
                entity: "trade",
                id: active.id,
                data: active,
              });
            }
            send(client, { type: "delta", seq: nextSeq(), ops });
          });
        }
      }
    });

    socket.on("close", () => {
      clients.delete(client);
      console.log(`[gateway] client disconnected (${clients.size})`);
    });
  });

  await app.listen({ host: cfg.host, port: cfg.port });
  console.log(`[gateway] http+ws on ${cfg.host}:${cfg.port}${cfg.wsPath}`);
  console.log(`[gateway] cookie=${COOKIE} auth required for /ws and /api/*`);

  const roundMatcher = new RoundMatcher(db);

  try {
    await episodeTracker.start();
  } catch (err) {
    console.error("[analytics] failed to start episode tracker", err);
  }
  try {
    await roundMatcher.start();
  } catch (err) {
    console.error("[matcher] failed to start", err);
  }

  startCircuitBreakerLoop(db);

  const shutdown = async () => {
    try {
      await episodeTracker.stop();
    } catch (err) {
      console.error("[analytics] stop error", err);
    }
    try {
      await roundMatcher.stop();
    } catch (err) {
      console.error("[matcher] stop error", err);
    }
    for (const c of clients) {
      send(c, { type: "server_restarting" });
      c.socket.close();
    }
    await app.close();
    await sub.quit();
    await redis.quit();
    await closePool();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[gateway] fatal", err);
  process.exit(1);
});
