import {
  DEFAULT_SMOKE_MAX_NOTIONAL_USDT,
  READINESS_CHECK_IDS,
  allManualChecksDone,
  normalizeLiveReadiness,
  type LiveReadiness,
  type ReadinessAutoProof,
  type ReadinessCheckId,
} from "@cad/shared";
import type pg from "pg";

export type NeedsAttentionRow = {
  id: string;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  guided_state: string | null;
  status: string;
  failure_reason: string | null;
  notional_usdt: number;
  started_at: number;
  mode: string;
};

export async function loadSmokeMaxNotional(db: pg.Pool): Promise<number> {
  const { rows } = await db.query<{ value_json: unknown }>(
    `SELECT value_json FROM app_settings WHERE key = 'smoke_max_notional_usdt'`,
  );
  const n = Number(rows[0]?.value_json);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SMOKE_MAX_NOTIONAL_USDT;
}

export async function loadLiveReadiness(db: pg.Pool): Promise<LiveReadiness> {
  const { rows } = await db.query<{ value_json: unknown }>(
    `SELECT value_json FROM app_settings WHERE key = 'live_readiness_json'`,
  );
  return normalizeLiveReadiness(rows[0]?.value_json);
}

export async function saveLiveReadiness(
  db: pg.Pool,
  readiness: LiveReadiness,
  userId: string | null,
): Promise<void> {
  await db.query(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
     VALUES ('live_readiness_json', $1::jsonb, $2, now())
     ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
    [JSON.stringify(readiness), userId],
  );
}

export async function computeReadinessProofs(
  db: pg.Pool,
): Promise<ReadinessAutoProof[]> {
  const [
    paper,
    bybitLive,
    altLive,
    unwind,
    needsAttn,
  ] = await Promise.all([
    db.query<{ n: string; id: string | null }>(
      `SELECT COUNT(*)::text AS n,
              (ARRAY_AGG(id ORDER BY ended_at DESC NULLS LAST))[1]::text AS id
       FROM executed_trades
       WHERE kind = 'guided' AND mode = 'paper' AND status = 'completed'`,
    ),
    db.query<{ n: string; id: string | null }>(
      `SELECT COUNT(*)::text AS n,
              (ARRAY_AGG(id ORDER BY ended_at DESC NULLS LAST))[1]::text AS id
       FROM executed_trades
       WHERE kind = 'guided' AND mode = 'live' AND status = 'completed'
         AND buy_exchange = 'bybit'`,
    ),
    db.query<{ n: string; id: string | null }>(
      `SELECT COUNT(*)::text AS n,
              (ARRAY_AGG(id ORDER BY ended_at DESC NULLS LAST))[1]::text AS id
       FROM executed_trades
       WHERE kind = 'guided' AND mode = 'live' AND status = 'completed'
         AND buy_exchange IN ('gate', 'bingx', 'okx')`,
    ),
    db.query<{ n: string; id: string | null }>(
      `SELECT COUNT(*)::text AS n,
              (ARRAY_AGG(id ORDER BY ended_at DESC NULLS LAST))[1]::text AS id
       FROM executed_trades
       WHERE kind = 'guided'
         AND (
           guided_state IN ('aborted_unwound', 'failed_unwound')
           OR status IN ('aborted_unwound', 'failed_unwound')
         )`,
    ),
    db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM executed_trades
       WHERE kind = 'guided'
         AND (status = 'needs_attention' OR guided_state = 'needs_attention')`,
    ),
  ]);

  const paperN = Number(paper.rows[0]?.n ?? 0);
  const bybitN = Number(bybitLive.rows[0]?.n ?? 0);
  const altN = Number(altLive.rows[0]?.n ?? 0);
  const unwindN = Number(unwind.rows[0]?.n ?? 0);
  const attnN = Number(needsAttn.rows[0]?.n ?? 0);

  const out: ReadinessAutoProof[] = [
    {
      id: "paper_x3",
      ok: paperN >= 3,
      detail: `paper completed: ${paperN}/3`,
      proof: paper.rows[0]?.id ?? null,
    },
    {
      id: "live_bybit_buy",
      ok: bybitN >= 1,
      detail: `live Bybit buy completed: ${bybitN}`,
      proof: bybitLive.rows[0]?.id ?? null,
    },
    {
      id: "live_alt_buy",
      ok: altN >= 1,
      detail: `live Gate/BingX buy completed: ${altN}`,
      proof: altLive.rows[0]?.id ?? null,
    },
    {
      id: "abort_unwind",
      ok: unwindN >= 1,
      detail: `unwind rounds: ${unwindN}`,
      proof: unwind.rows[0]?.id ?? null,
    },
  ];

  // Extra diagnostic (not a checklist id) — attached as synthetic via detail consumers
  void attnN;
  return out;
}

export async function countNeedsAttention(db: pg.Pool): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM executed_trades
     WHERE kind = 'guided'
       AND (status = 'needs_attention' OR guided_state = 'needs_attention')`,
  );
  return Number(rows[0]?.n ?? 0);
}

/** Recent guided rounds for Admin smoke evidence (F2.2) — ids only, no secrets. */
export type SmokeEvidenceRow = {
  id: string;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  guided_state: string | null;
  status: string;
  mode: string;
  notional_usdt: number;
  realized_pnl_usdt: number | null;
  started_at: number;
  ended_at: number | null;
};

export async function listSmokeEvidence(
  db: pg.Pool,
  limit = 25,
): Promise<SmokeEvidenceRow[]> {
  const { rows } = await db.query<{
    id: string;
    symbol: string;
    buy_exchange: string;
    sell_exchange: string;
    guided_state: string | null;
    status: string;
    mode: string;
    notional_usdt: string;
    realized_pnl_usdt: string | null;
    started_at: Date;
    ended_at: Date | null;
  }>(
    `SELECT id, symbol, buy_exchange, sell_exchange, guided_state, status, mode,
            notional_usdt::text, realized_pnl_usdt::text, started_at, ended_at
     FROM executed_trades
     WHERE kind = 'guided'
     ORDER BY started_at DESC
     LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: r.id,
    symbol: r.symbol,
    buy_exchange: r.buy_exchange,
    sell_exchange: r.sell_exchange,
    guided_state: r.guided_state,
    status: r.status,
    mode: r.mode,
    notional_usdt: Number(r.notional_usdt),
    realized_pnl_usdt:
      r.realized_pnl_usdt != null && Number.isFinite(Number(r.realized_pnl_usdt))
        ? Number(r.realized_pnl_usdt)
        : null,
    started_at: new Date(r.started_at).getTime(),
    ended_at: r.ended_at ? new Date(r.ended_at).getTime() : null,
  }));
}

export async function listNeedsAttention(
  db: pg.Pool,
  limit = 40,
): Promise<NeedsAttentionRow[]> {
  const { rows } = await db.query<{
    id: string;
    symbol: string;
    buy_exchange: string;
    sell_exchange: string;
    guided_state: string | null;
    status: string;
    failure_reason: string | null;
    notional_usdt: string;
    started_at: Date;
    mode: string;
  }>(
    `SELECT id, symbol, buy_exchange, sell_exchange, guided_state, status,
            failure_reason, notional_usdt::text, started_at, mode
     FROM executed_trades
     WHERE kind = 'guided'
       AND (status = 'needs_attention' OR guided_state = 'needs_attention')
     ORDER BY started_at DESC
     LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: r.id,
    symbol: r.symbol,
    buy_exchange: r.buy_exchange,
    sell_exchange: r.sell_exchange,
    guided_state: r.guided_state,
    status: r.status,
    failure_reason: r.failure_reason,
    notional_usdt: Number(r.notional_usdt),
    started_at: new Date(r.started_at).getTime(),
    mode: r.mode,
  }));
}

export function mergeChecksFromClient(
  prev: LiveReadiness,
  patch: Partial<Record<ReadinessCheckId, { checked?: boolean; note?: string }>>,
): LiveReadiness {
  const checks = { ...prev.checks };
  for (const id of READINESS_CHECK_IDS) {
    const p = patch[id];
    if (!p) continue;
    checks[id] = {
      ...checks[id],
      checked: p.checked === true,
      note: typeof p.note === "string" ? p.note : checks[id].note,
    };
  }
  return { ...prev, checks };
}

export function applyGoDecision(
  prev: LiveReadiness,
  go: boolean,
  userId: string,
  revokeReason?: string | null,
): { ok: true; readiness: LiveReadiness } | { ok: false; message: string } {
  if (go) {
    if (!allManualChecksDone(prev)) {
      return {
        ok: false,
        message: "Отметьте все пункты чеклиста перед Go",
      };
    }
    return {
      ok: true,
      readiness: {
        ...prev,
        go: true,
        go_set_at: Date.now(),
        go_set_by: userId,
        revoked_at: null,
        revoke_reason: null,
      },
    };
  }
  return {
    ok: true,
    readiness: {
      ...prev,
      go: false,
      revoked_at: Date.now(),
      revoke_reason: revokeReason?.trim() || "revoked",
    },
  };
}
