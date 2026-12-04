import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import {
  RedisChannels,
  RedisKeys,
  emptyPnlSummary,
  type BalancesAggregate,
  type ExecutedTrade,
  type ExchangeId,
  type GuidedRoundMode,
  type GuidedRoundState,
  type GuidedTradeLegs,
  type PnlSummary,
  type RebalancePlan,
  type TradeKind,
  type TradeStatus,
} from "@cad/shared";
import { requireAuth, type SessionUser } from "./auth.js";

export type TradeRow = {
  id: string;
  user_id: string;
  spread_id: string;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  notional_usdt: string;
  net_pct_at_take: string | null;
  status: TradeStatus;
  checklist_json: Record<string, boolean> | null;
  balance_before_usdt: string | null;
  balance_after_usdt: string | null;
  realized_pnl_usdt: string | null;
  balance_warning: string | null;
  started_at: Date;
  ended_at: Date | null;
  notes: string | null;
  kind?: string | null;
  guided_state?: string | null;
  mode?: string | null;
  network?: string | null;
  network_label?: string | null;
  expected_net_usdt?: string | null;
  expected_net_pct?: string | null;
  rebalance_plan_json?: RebalancePlan | null;
  step_index?: number | null;
  step_label?: string | null;
  legs_json?: GuidedTradeLegs | null;
  client_buy_order_id?: string | null;
  buy_order_id?: string | null;
  buy_fill_qty?: string | null;
  buy_fill_price?: string | null;
  buy_fee_usdt?: string | null;
  mid_at_confirm?: string | null;
  failure_reason?: string | null;
  unwind_confirm_required?: boolean | null;
  withdraw_address?: string | null;
  withdraw_network?: string | null;
  asset_withdraw_id?: string | null;
};

export function rowToTrade(r: TradeRow): ExecutedTrade {
  const kind: TradeKind = r.kind === "guided" ? "guided" : "manual";
  return {
    id: r.id,
    user_id: r.user_id,
    spread_id: r.spread_id,
    symbol: r.symbol,
    buy_exchange: r.buy_exchange as ExchangeId,
    sell_exchange: r.sell_exchange as ExchangeId,
    notional_usdt: Number(r.notional_usdt),
    net_pct_at_take:
      r.net_pct_at_take != null ? Number(r.net_pct_at_take) : null,
    status: r.status,
    checklist: r.checklist_json ?? {},
    balance_before_usdt:
      r.balance_before_usdt != null ? Number(r.balance_before_usdt) : null,
    balance_after_usdt:
      r.balance_after_usdt != null ? Number(r.balance_after_usdt) : null,
    realized_pnl_usdt:
      r.realized_pnl_usdt != null ? Number(r.realized_pnl_usdt) : null,
    balance_warning: r.balance_warning,
    started_at: new Date(r.started_at).getTime(),
    ended_at: r.ended_at ? new Date(r.ended_at).getTime() : null,
    notes: r.notes,
    kind,
    guided_state: (r.guided_state as GuidedRoundState | null) ?? null,
    mode: (r.mode as GuidedRoundMode | null) ?? null,
    network: r.network ?? null,
    network_label: r.network_label ?? null,
    expected_net_usdt:
      r.expected_net_usdt != null ? Number(r.expected_net_usdt) : null,
    expected_net_pct:
      r.expected_net_pct != null ? Number(r.expected_net_pct) : null,
    rebalance_plan: r.rebalance_plan_json ?? null,
    step_index: r.step_index ?? null,
    step_label: r.step_label ?? null,
    legs: r.legs_json ?? null,
    client_buy_order_id: r.client_buy_order_id ?? null,
    buy_order_id: r.buy_order_id ?? null,
    buy_fill_qty: r.buy_fill_qty != null ? Number(r.buy_fill_qty) : null,
    buy_fill_price:
      r.buy_fill_price != null ? Number(r.buy_fill_price) : null,
    buy_fee_usdt: r.buy_fee_usdt != null ? Number(r.buy_fee_usdt) : null,
    mid_at_confirm:
      r.mid_at_confirm != null ? Number(r.mid_at_confirm) : null,
    failure_reason: r.failure_reason ?? null,
    unwind_confirm_required: Boolean(r.unwind_confirm_required),
    withdraw_address: r.withdraw_address ?? null,
    withdraw_network: r.withdraw_network ?? null,
    asset_withdraw_id: r.asset_withdraw_id ?? null,
  };
}

export async function readAggregate(
  redis: Redis,
): Promise<BalancesAggregate | null> {
  const raw = await redis.get(RedisKeys.balancesAggregate);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BalancesAggregate;
  } catch {
    return null;
  }
}

export async function forceBalancePoll(
  redis: Redis,
  userId: string,
  prevTakenAt: number,
): Promise<BalancesAggregate | null> {
  await redis.publish(
    RedisChannels.balancesCmd,
    JSON.stringify({ type: "force_poll", by: userId, reason: "trade_complete" }),
  );
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 400));
    const agg = await readAggregate(redis);
    if (agg && agg.taken_at > prevTakenAt) return agg;
  }
  return readAggregate(redis);
}

/** Ask wallet-worker to refresh network fees; wait until asset ts moves. */
export async function forceWalletPoll(
  redis: Redis,
  exchange: ExchangeId,
  asset: string,
  prevTs: number,
  by = "gateway",
): Promise<number> {
  await redis.publish(
    RedisChannels.walletCmd,
    JSON.stringify({
      type: "force_poll",
      by,
      reason: "withdraw_fee_check",
      exchange,
      asset: asset.toUpperCase(),
    }),
  );
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 400));
    const raw = await redis.get(RedisKeys.wallet(exchange, asset));
    if (!raw) continue;
    try {
      const row = JSON.parse(raw) as { ts?: number };
      if (typeof row.ts === "number" && row.ts > prevTs) return row.ts;
    } catch {
      /* ignore */
    }
  }
  const raw = await redis.get(RedisKeys.wallet(exchange, asset));
  if (!raw) return prevTs;
  try {
    const row = JSON.parse(raw) as { ts?: number };
    return typeof row.ts === "number" ? row.ts : prevTs;
  } catch {
    return prevTs;
  }
}

export async function loadActiveTrade(
  db: pg.Pool,
  userId: string,
): Promise<ExecutedTrade | null> {
  const { rows } = await db.query<TradeRow>(
    `SELECT * FROM executed_trades
     WHERE user_id = $1 AND status = 'in_progress'
     ORDER BY started_at DESC LIMIT 1`,
    [userId],
  );
  return rows[0] ? rowToTrade(rows[0]) : null;
}

/** Compute P&L windows in operator timezone (default Asia/Ho_Chi_Minh). */
export async function computePnlSummary(
  db: pg.Pool,
  userId: string,
  timezone: string,
): Promise<PnlSummary> {
  const tz = timezone || "Asia/Ho_Chi_Minh";
  try {
    const { rows } = await db.query<{
      day_usdt: string;
      week_usdt: string;
      month_usdt: string;
      trades_completed: string;
      trades_in_progress: string;
      wins: string;
      avg_duration_s: string | null;
      avg_net_pct: string | null;
    }>(
      `WITH bounds AS (
         SELECT
           (date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2) AS day_start,
           (date_trunc('week', now() AT TIME ZONE $2) AT TIME ZONE $2) AS week_start,
           (date_trunc('month', now() AT TIME ZONE $2) AT TIME ZONE $2) AS month_start
       ),
       done AS (
         SELECT *
         FROM executed_trades
         WHERE user_id = $1
           AND status = 'completed'
           AND ended_at IS NOT NULL
           -- Live economic PnL only (paper estimate excluded)
           AND (mode IS DISTINCT FROM 'paper')
       )
       SELECT
         COALESCE((SELECT SUM(realized_pnl_usdt) FROM done, bounds WHERE ended_at >= bounds.day_start), 0) AS day_usdt,
         COALESCE((SELECT SUM(realized_pnl_usdt) FROM done, bounds WHERE ended_at >= bounds.week_start), 0) AS week_usdt,
         COALESCE((SELECT SUM(realized_pnl_usdt) FROM done, bounds WHERE ended_at >= bounds.month_start), 0) AS month_usdt,
         (SELECT COUNT(*)::text FROM done) AS trades_completed,
         (SELECT COUNT(*)::text FROM executed_trades WHERE user_id = $1 AND status = 'in_progress') AS trades_in_progress,
         (SELECT COUNT(*)::text FROM done WHERE COALESCE(realized_pnl_usdt, 0) > 0) AS wins,
         (SELECT AVG(EXTRACT(EPOCH FROM (ended_at - started_at))) FROM done) AS avg_duration_s,
         (SELECT AVG(net_pct_at_take) FROM done WHERE net_pct_at_take IS NOT NULL) AS avg_net_pct
      `,
      [userId, tz],
    );
    const r = rows[0];
    if (!r) return emptyPnlSummary(tz);
    const completed = Number(r.trades_completed) || 0;
    const wins = Number(r.wins) || 0;
    return {
      day_usdt: Number(r.day_usdt) || 0,
      week_usdt: Number(r.week_usdt) || 0,
      month_usdt: Number(r.month_usdt) || 0,
      timezone: tz,
      trades_completed: completed,
      trades_in_progress: Number(r.trades_in_progress) || 0,
      win_rate: completed > 0 ? wins / completed : null,
      avg_duration_s:
        r.avg_duration_s != null ? Number(r.avg_duration_s) : null,
      avg_net_pct: r.avg_net_pct != null ? Number(r.avg_net_pct) : null,
    };
  } catch (err) {
    console.warn(
      "[trades] pnl query failed",
      err instanceof Error ? err.message : err,
    );
    return emptyPnlSummary(tz);
  }
}

export async function publishTrade(
  redis: Redis,
  trade: ExecutedTrade | null,
  userId: string,
): Promise<void> {
  if (trade) {
    await redis.set(RedisKeys.activeTrade(userId), JSON.stringify(trade));
    await redis.publish(
      RedisChannels.trades,
      JSON.stringify({ type: "trade", data: trade, user_id: userId }),
    );
  } else {
    await redis.del(RedisKeys.activeTrade(userId));
    await redis.publish(
      RedisChannels.trades,
      JSON.stringify({ type: "trade_clear", user_id: userId }),
    );
  }
}

export async function registerTradeRoutes(
  app: FastifyInstance,
  db: pg.Pool,
  redis: Redis,
): Promise<void> {
  app.get("/api/trades/active", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const trade = await loadActiveTrade(db, user.id);
    return { trade };
  });

  app.get("/api/pnl", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const pnl = await computePnlSummary(db, user.id, user.timezone);
    return { pnl };
  });

  app.post<{
    Body: {
      spread_id?: string;
      symbol?: string;
      buy_exchange?: string;
      sell_exchange?: string;
      notional_usdt?: number;
      net_pct?: number;
    };
  }>("/api/trades/take", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;

    const spreadId = (req.body?.spread_id ?? "").trim();
    const symbol = (req.body?.symbol ?? "").trim();
    const buy = (req.body?.buy_exchange ?? "").trim().toLowerCase();
    const sell = (req.body?.sell_exchange ?? "").trim().toLowerCase();
    const notional = Number(req.body?.notional_usdt);
    const netPct =
      req.body?.net_pct != null ? Number(req.body.net_pct) : null;

    if (!spreadId || !symbol || !buy || !sell || !(notional > 0)) {
      return reply.code(400).send({
        error: "invalid_body",
        message: "Нужны spread_id, symbol, биржи и notional > 0",
      });
    }

    const existing = await loadActiveTrade(db, user.id);
    if (existing) {
      return reply.code(409).send({
        error: "already_active",
        message: "Уже есть сделка в работе",
        trade: existing,
      });
    }

    const lockKey = RedisKeys.tradeLock(spreadId);
    const locked = await redis.set(lockKey, user.id, "EX", 3600, "NX");
    if (locked !== "OK") {
      const holder = await redis.get(lockKey);
      if (holder !== user.id) {
        return reply.code(409).send({
          error: "spread_locked",
          message: "Эта связка уже взята в работу",
        });
      }
    }

    const agg = await readAggregate(redis);
    const before = agg?.total_equity_usdt ?? null;

    try {
      const { rows } = await db.query<TradeRow>(
        `INSERT INTO executed_trades
           (user_id, spread_id, symbol, buy_exchange, sell_exchange,
            notional_usdt, net_pct_at_take, status, balance_before_usdt, kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'in_progress',$8,'manual')
         RETURNING *`,
        [
          user.id,
          spreadId,
          symbol,
          buy,
          sell,
          notional,
          netPct,
          before,
        ],
      );
      const trade = rowToTrade(rows[0]!);
      await publishTrade(redis, trade, user.id);
      return { ok: true, trade };
    } catch (err) {
      await redis.del(lockKey);
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes("executed_trades_one_active_per_user") ||
        msg.includes("executed_trades_one_active_per_route")
      ) {
        const again = await loadActiveTrade(db, user.id);
        return reply.code(409).send({
          error: "already_active",
          message: "Этот маршрут или слот уже занят",
          trade: again,
        });
      }
      return reply.code(500).send({ error: "take_failed", message: msg });
    }
  });

  app.patch<{
    Params: { id: string };
    Body: {
      checklist?: Record<string, boolean>;
      notes?: string;
    };
  }>("/api/trades/:id", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const trade = await getOwnedInProgress(db, user, req.params.id, reply);
    if (!trade) return;

    const checklist = req.body?.checklist ?? trade.checklist;
    const notes =
      req.body?.notes !== undefined ? req.body.notes : trade.notes;

    const { rows } = await db.query<TradeRow>(
      `UPDATE executed_trades
       SET checklist_json = $2::jsonb, notes = $3
       WHERE id = $1
       RETURNING *`,
      [trade.id, JSON.stringify(checklist), notes],
    );
    const updated = rowToTrade(rows[0]!);
    await publishTrade(redis, updated, user.id);
    return { ok: true, trade: updated };
  });

  for (const status of ["complete", "abandon", "fail"] as const) {
    app.post<{ Params: { id: string } }>(
      `/api/trades/:id/${status}`,
      async (req, reply) => {
        const user = await requireAuth(req, reply, db);
        if (!user) return;
        const trade = await getOwnedInProgress(db, user, req.params.id, reply);
        if (!trade) return;

        let after: number | null = trade.balance_after_usdt;
        let pnl: number | null = trade.realized_pnl_usdt;
        let warning: string | null = trade.balance_warning;
        const finalStatus: TradeStatus =
          status === "complete"
            ? "completed"
            : status === "abandon"
              ? "abandoned"
              : "failed";

        if (status === "complete") {
          const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
          const agg = await forceBalancePoll(redis, user.id, prevTaken);
          after = agg?.total_equity_usdt ?? null;
          if (trade.balance_before_usdt != null && after != null) {
            pnl = after - trade.balance_before_usdt;
            const expected =
              trade.net_pct_at_take != null
                ? (trade.notional_usdt * trade.net_pct_at_take) / 100
                : null;
            if (
              expected != null &&
              Math.abs(pnl - expected) > Math.max(25, Math.abs(expected) * 3)
            ) {
              warning =
                "Изменение баланса сильно отличается от ожидаемого net% — возможны сторонние движения.";
            }
          } else {
            warning =
              "Не удалось прочитать баланс после poll — P&L может быть неточным.";
          }
        }

        const { rows } = await db.query<TradeRow>(
          `UPDATE executed_trades
           SET status = $2,
               balance_after_usdt = $3,
               realized_pnl_usdt = $4,
               balance_warning = $5,
               ended_at = now()
           WHERE id = $1
           RETURNING *`,
          [trade.id, finalStatus, after, pnl, warning],
        );
        const updated = rowToTrade(rows[0]!);
        await redis.del(RedisKeys.tradeLock(trade.spread_id));
        await publishTrade(redis, null, user.id);
        await redis.publish(
          RedisChannels.trades,
          JSON.stringify({
            type: "trade_ended",
            data: updated,
            user_id: user.id,
          }),
        );
        const pnlSummary = await computePnlSummary(db, user.id, user.timezone);
        return { ok: true, trade: updated, pnl: pnlSummary };
      },
    );
  }
}

async function getOwnedInProgress(
  db: pg.Pool,
  user: SessionUser,
  id: string,
  reply: { code: (n: number) => { send: (b: unknown) => unknown } },
): Promise<ExecutedTrade | null> {
  const { rows } = await db.query<TradeRow>(
    `SELECT * FROM executed_trades WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    reply.code(404).send({ error: "not_found", message: "Сделка не найдена" });
    return null;
  }
  if (row.user_id !== user.id) {
    reply.code(403).send({ error: "forbidden", message: "Чужая сделка" });
    return null;
  }
  if (row.status !== "in_progress") {
    reply
      .code(409)
      .send({ error: "not_active", message: "Сделка уже завершена" });
    return null;
  }
  return rowToTrade(row);
}
