/**
 * AP4: execute guided start for an expired veto (server-side).
 * Reuses buildRoundPreview + same insert path as POST /api/rounds via shared helper.
 */
import type { Redis } from "ioredis";
import type pg from "pg";
import { startGuidedRound } from "./rounds.js";
import {
  deleteProcess,
  getProcess,
  saveProcess,
  type CadProcess,
} from "./autopilotProcesses.js";
import { opsLog } from "./opsLog.js";
import { audit } from "./db.js";

export async function executeVetoStart(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  processId: string;
}): Promise<{ ok: boolean; message: string; tradeId?: string }> {
  const proc = await getProcess(params.redis, params.processId);
  if (!proc || proc.kind !== "veto_pending") {
    return { ok: false, message: "veto process gone" };
  }
  if (!proc.spread_id || !(proc.amount_usdt > 0)) {
    await deleteProcess(params.redis, proc.id);
    return { ok: false, message: "invalid veto payload" };
  }

  proc.state = "starting";
  proc.panel.last_event = "starting";
  await saveProcess(params.redis, proc);

  const result = await startGuidedRound({
    db: params.db,
    redis: params.redis,
    masterKey: params.masterKey,
    userId: proc.user_id,
    spreadId: proc.spread_id,
    amountUsdt: proc.amount_usdt,
    warnConfirmed: true,
    source: "autopilot",
  });

  if (!result.ok) {
    opsLog({
      level: "warn",
      scope: "autopilot",
      message: "veto start failed",
      meta: { process_id: proc.id, error: result.error, message: result.message },
    });
    proc.state = "cancelled";
    proc.panel.blockers = [result.message];
    proc.panel.last_event = result.error;
    await saveProcess(params.redis, proc);
    setTimeout(() => void deleteProcess(params.redis, proc.id), 20_000);
    return { ok: false, message: result.message };
  }

  const trade = result.trade;
  const next: CadProcess = {
    ...proc,
    kind: "guided_round",
    trade_id: trade.id,
    state: trade.guided_state ?? "in_progress",
    veto_deadline_at: null,
    panel: {
      phase: trade.guided_state,
      pnl_running: null,
      blockers: [],
      last_event: "auto_started",
    },
  };
  await saveProcess(params.redis, next);
  await audit(params.db, proc.user_id, "autopilot_auto_start", {
    process_id: proc.id,
    trade_id: trade.id,
    spread_id: proc.spread_id,
    symbol: proc.symbol,
    amount_usdt: proc.amount_usdt,
    aes_score: proc.aes_score,
  });
  void import("./telegramOps.js")
    .then(({ notifyRoundStartP1 }) =>
      notifyRoundStartP1({
        redis: params.redis,
        tradeId: trade.id,
        symbol: proc.symbol,
        buy: proc.buy_exchange,
        sell: proc.sell_exchange,
        amountUsdt: proc.amount_usdt,
        aesScore: proc.aes_score,
      }),
    )
    .catch(() => undefined);
  return { ok: true, message: "started", tradeId: trade.id };
}
