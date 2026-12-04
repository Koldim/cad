/**
 * Autopilot / guided process tray (AP3) + veto_pending (AP4).
 * Redis-backed; survives UI refresh. Manual rounds sync via syncProcessFromTrade.
 */
import { randomUUID } from "node:crypto";
import type { ExecutedTrade } from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { loadActiveTrade } from "./trades.js";
import { opsLog } from "./opsLog.js";

export type ProcessKind =
  | "veto_pending"
  | "guided_round"
  | "aborting"
  | "halted_notice";

export type ProcessSource = "autopilot" | "manual";

export type CadProcess = {
  id: string;
  kind: ProcessKind;
  trade_id: string | null;
  spread_id: string | null;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  network: string | null;
  amount_usdt: number;
  aes_score: number | null;
  reasons: string[];
  state: string;
  created_at: number;
  updated_at: number;
  veto_deadline_at: number | null;
  source: ProcessSource;
  user_id: string;
  panel: {
    phase: string | null;
    pnl_running: number | null;
    blockers: string[];
    last_event: string | null;
  };
  meta?: Record<string, unknown>;
};

const KEY = "autopilot:processes";
const INDEX = "autopilot:process_ids";

export async function listProcesses(redis: Redis): Promise<CadProcess[]> {
  const ids = await redis.zrange(INDEX, 0, -1);
  if (!ids.length) return [];
  const pipe = redis.pipeline();
  for (const id of ids) pipe.hget(KEY, id);
  const raw = await pipe.exec();
  const out: CadProcess[] = [];
  for (const row of raw ?? []) {
    const [, val] = row;
    if (typeof val !== "string" || !val) continue;
    try {
      out.push(JSON.parse(val) as CadProcess);
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => a.created_at - b.created_at);
}

export async function getProcess(
  redis: Redis,
  id: string,
): Promise<CadProcess | null> {
  const raw = await redis.hget(KEY, id);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CadProcess;
  } catch {
    return null;
  }
}

export async function saveProcess(
  redis: Redis,
  proc: CadProcess,
): Promise<void> {
  proc.updated_at = Date.now();
  await redis.hset(KEY, proc.id, JSON.stringify(proc));
  await redis.zadd(INDEX, proc.created_at, proc.id);
  await redis.publish(
    "pub:autopilot:processes",
    JSON.stringify({ type: "upsert", process: proc }),
  );
}

export async function deleteProcess(
  redis: Redis,
  id: string,
): Promise<void> {
  await redis.hdel(KEY, id);
  await redis.zrem(INDEX, id);
  await redis.publish(
    "pub:autopilot:processes",
    JSON.stringify({ type: "delete", id }),
  );
}

export async function findVetoPending(redis: Redis): Promise<CadProcess | null> {
  const all = await listProcesses(redis);
  return all.find((p) => p.kind === "veto_pending") ?? null;
}

export async function findByTradeId(
  redis: Redis,
  tradeId: string,
): Promise<CadProcess | null> {
  const all = await listProcesses(redis);
  return all.find((p) => p.trade_id === tradeId) ?? null;
}

export async function countActiveGuided(redis: Redis): Promise<number> {
  const all = await listProcesses(redis);
  return all.filter(
    (p) =>
      p.kind === "guided_round" ||
      p.kind === "aborting" ||
      p.kind === "veto_pending",
  ).length;
}

export async function cancelAllVetoPending(redis: Redis): Promise<number> {
  const all = await listProcesses(redis);
  let n = 0;
  for (const p of all) {
    if (p.kind !== "veto_pending") continue;
    await deleteProcess(redis, p.id);
    n += 1;
  }
  return n;
}

export function createVetoProcess(params: {
  userId: string;
  spreadId: string;
  symbol: string;
  buy: string;
  sell: string;
  network: string | null;
  amountUsdt: number;
  aesScore: number;
  reasons: string[];
  vetoMs: number;
}): CadProcess {
  const now = Date.now();
  return {
    id: randomUUID(),
    kind: "veto_pending",
    trade_id: null,
    spread_id: params.spreadId,
    symbol: params.symbol,
    buy_exchange: params.buy,
    sell_exchange: params.sell,
    network: params.network,
    amount_usdt: params.amountUsdt,
    aes_score: params.aesScore,
    reasons: params.reasons,
    state: "veto_pending",
    created_at: now,
    updated_at: now,
    veto_deadline_at: now + params.vetoMs,
    source: "autopilot",
    user_id: params.userId,
    panel: {
      phase: "veto_pending",
      pnl_running: null,
      blockers: [],
      last_event: "armed veto",
    },
  };
}

export async function syncProcessFromTrade(
  redis: Redis,
  trade: ExecutedTrade | null,
  opts?: { db?: pg.Pool },
): Promise<void> {
  if (!trade || trade.kind !== "guided") return;

  if (trade.status !== "in_progress") {
    const existing = await findByTradeId(redis, trade.id);
    if (existing) {
      existing.kind =
        trade.guided_state?.includes("abort") || trade.status === "abandoned"
          ? "aborting"
          : existing.kind;
      existing.state = trade.status;
      existing.panel = {
        phase: trade.guided_state,
        pnl_running: trade.realized_pnl_usdt,
        blockers: trade.failure_reason ? [trade.failure_reason] : [],
        last_event: `ended:${trade.status}`,
      };
      // AP5: learning on terminal autopilot rounds
      if (existing.source === "autopilot" && opts?.db) {
        void (async () => {
          try {
            const { recordAutopilotOutcome } = await import(
              "./autopilotLearning.js"
            );
            const { rows } = await opts.db!.query<{
              key: string;
              value_json: unknown;
            }>(`SELECT key, value_json FROM app_settings`);
            const settings = new Map(
              rows.map((r) => [r.key, r.value_json] as const),
            );
            const bookRaw = (existing.meta as { book?: string } | undefined)
              ?.book;
            await recordAutopilotOutcome({
              db: opts.db!,
              redis,
              trade,
              settings,
              source: "autopilot",
              book:
                bookRaw === "careful" || bookRaw === "risky" ? bookRaw : null,
            });
          } catch (err) {
            opsLog({
              level: "warn",
              scope: "autopilot",
              message: "outcome record failed",
              meta: {
                err: err instanceof Error ? err.message : String(err),
              },
            });
          }
        })();
      }
      // Terminal / broken rounds leave the tray immediately (no sticky ghost tabs)
      await deleteProcess(redis, existing.id);
    }
    return;
  }

  let proc = await findByTradeId(redis, trade.id);
  const now = Date.now();
  if (!proc) {
    proc = {
      id: randomUUID(),
      kind: "guided_round",
      trade_id: trade.id,
      spread_id: trade.spread_id,
      symbol: trade.symbol,
      buy_exchange: trade.buy_exchange,
      sell_exchange: trade.sell_exchange,
      network: trade.network ?? trade.withdraw_network,
      amount_usdt: trade.notional_usdt,
      aes_score: null,
      reasons: [],
      state: trade.guided_state ?? "in_progress",
      created_at: trade.started_at || now,
      updated_at: now,
      veto_deadline_at: null,
      source: "manual",
      user_id: trade.user_id,
      panel: {
        phase: trade.guided_state,
        pnl_running: trade.legs?.pnl?.running_usdt ?? null,
        blockers: [],
        last_event: "synced",
      },
    };
  } else {
    proc.kind = "guided_round";
    proc.state = trade.guided_state ?? "in_progress";
    proc.network = trade.network ?? trade.withdraw_network;
    proc.panel = {
      phase: trade.guided_state,
      pnl_running: trade.legs?.pnl?.running_usdt ?? null,
      blockers: trade.failure_reason ? [trade.failure_reason] : [],
      last_event: trade.step_label ?? proc.panel.last_event,
    };
  }
  await saveProcess(redis, proc);
}

const TERMINAL_STATES = new Set([
  "completed",
  "failed",
  "abandoned",
  "aborted",
  "aborted_unwound",
  "needs_attention",
]);

/**
 * Drop ghost / broken tray entries: trade missing or not in_progress,
 * expired veto, terminal panel state left after restart.
 */
export async function pruneStaleProcesses(
  db: pg.Pool,
  redis: Redis,
): Promise<number> {
  const all = await listProcesses(redis);
  if (!all.length) return 0;
  const now = Date.now();
  let n = 0;

  for (const p of all) {
    let drop = false;

    if (p.kind === "halted_notice" && now - p.updated_at > 90_000) {
      drop = true;
    } else if (p.kind === "veto_pending") {
      if (p.veto_deadline_at != null && now > p.veto_deadline_at + 120_000) {
        drop = true;
      }
    } else if (p.trade_id) {
      try {
        const { rows } = await db.query<{
          status: string;
          guided_state: string | null;
        }>(`SELECT status, guided_state FROM executed_trades WHERE id = $1`, [
          p.trade_id,
        ]);
        const row = rows[0];
        if (!row) drop = true;
        else if (row.status !== "in_progress") drop = true;
        else if (
          row.guided_state &&
          TERMINAL_STATES.has(row.guided_state)
        ) {
          drop = true;
        }
      } catch {
        drop = true;
      }
    } else {
      // guided/aborting without trade_id — broken ghost
      drop = true;
    }

    if (
      TERMINAL_STATES.has(p.state) ||
      TERMINAL_STATES.has(p.panel?.phase ?? "") ||
      (p.panel?.last_event?.startsWith("ended:") ?? false)
    ) {
      drop = true;
    }

    if (drop) {
      await deleteProcess(redis, p.id);
      n += 1;
    }
  }

  if (n > 0) {
    opsLog({
      scope: "autopilot",
      message: "pruned stale processes",
      meta: { removed: n },
    });
  }
  return n;
}

/** Rebuild tray from DB active trade (refresh / restart). */
export async function hydrateProcessesFromDb(
  db: pg.Pool,
  redis: Redis,
  userId?: string,
): Promise<void> {
  if (userId) {
    const t = await loadActiveTrade(db, userId);
    if (t) await syncProcessFromTrade(redis, t, { db });
    return;
  }
  const { rows } = await db.query<{ id: string }>(
    `SELECT DISTINCT user_id::text AS id FROM executed_trades
     WHERE status = 'in_progress' AND kind = 'guided'`,
  );
  for (const r of rows) {
    const t = await loadActiveTrade(db, r.id);
    if (t) await syncProcessFromTrade(redis, t, { db });
  }
  opsLog({
    scope: "autopilot",
    message: "processes hydrated",
    meta: { users: rows.length },
  });
}
