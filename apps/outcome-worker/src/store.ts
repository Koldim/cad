import type {
  DepositLeg,
  FillLeg,
  OutcomeExchangeId,
  WithdrawLeg,
} from "@cad/shared";
import type pg from "pg";

export type PollKind = "fills" | "withdrawals" | "deposits";

export type PollState = {
  cursor: Record<string, unknown>;
  last_success_at: number | null;
  last_error: string | null;
  rows_seen: number;
};

export async function loadPollState(
  db: pg.Pool,
  exchange: OutcomeExchangeId,
  kind: PollKind,
): Promise<PollState> {
  const { rows } = await db.query<{
    cursor_json: Record<string, unknown> | string;
    last_success_at: Date | null;
    last_error: string | null;
    rows_seen: string | number;
  }>(
    `SELECT cursor_json, last_success_at, last_error, rows_seen
     FROM outcome_poll_state WHERE exchange = $1 AND kind = $2`,
    [exchange, kind],
  );
  const row = rows[0];
  if (!row) {
    return { cursor: {}, last_success_at: null, last_error: null, rows_seen: 0 };
  }
  const cursor =
    typeof row.cursor_json === "string"
      ? (JSON.parse(row.cursor_json) as Record<string, unknown>)
      : (row.cursor_json ?? {});
  return {
    cursor,
    last_success_at: row.last_success_at
      ? row.last_success_at.getTime()
      : null,
    last_error: row.last_error,
    rows_seen: Number(row.rows_seen) || 0,
  };
}

export async function savePollState(
  db: pg.Pool,
  exchange: OutcomeExchangeId,
  kind: PollKind,
  patch: {
    cursor?: Record<string, unknown>;
    error?: string | null;
    rowsDelta?: number;
  },
): Promise<void> {
  const cur = await loadPollState(db, exchange, kind);
  const cursor = patch.cursor ?? cur.cursor;
  const err = patch.error === undefined ? cur.last_error : patch.error;
  const rows = cur.rows_seen + (patch.rowsDelta ?? 0);
  const ok = patch.error == null || patch.error === "";
  await db.query(
    `INSERT INTO outcome_poll_state
       (exchange, kind, cursor_json, last_success_at, last_error, rows_seen, updated_at)
     VALUES ($1, $2, $3::jsonb, CASE WHEN $4 THEN now() ELSE NULL END, $5, $6, now())
     ON CONFLICT (exchange, kind) DO UPDATE SET
       cursor_json = EXCLUDED.cursor_json,
       last_success_at = CASE
         WHEN $4 THEN now()
         ELSE outcome_poll_state.last_success_at
       END,
       last_error = EXCLUDED.last_error,
       rows_seen = EXCLUDED.rows_seen,
       updated_at = now()`,
    [exchange, kind, JSON.stringify(cursor), ok, err, rows],
  );
}

export async function upsertFills(
  db: pg.Pool,
  legs: Omit<FillLeg, "id">[],
): Promise<number> {
  let n = 0;
  for (const leg of legs) {
    const { rowCount } = await db.query(
      `INSERT INTO exchange_fills (
         exchange, exchange_trade_id, order_id, symbol, asset, side,
         price, qty, quote_qty, fee, fee_asset, is_maker, executed_at, raw_json
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, to_timestamp($13/1000.0), $14::jsonb
       )
       ON CONFLICT (exchange, exchange_trade_id) DO UPDATE SET
         order_id = EXCLUDED.order_id,
         side = EXCLUDED.side,
         price = EXCLUDED.price,
         qty = EXCLUDED.qty,
         quote_qty = EXCLUDED.quote_qty,
         fee = EXCLUDED.fee,
         fee_asset = EXCLUDED.fee_asset,
         is_maker = EXCLUDED.is_maker,
         executed_at = EXCLUDED.executed_at,
         raw_json = EXCLUDED.raw_json`,
      [
        leg.exchange,
        leg.exchange_trade_id,
        leg.order_id,
        leg.symbol,
        leg.asset,
        leg.side,
        leg.price,
        leg.qty,
        leg.quote_qty,
        leg.fee,
        leg.fee_asset,
        leg.is_maker,
        leg.executed_at,
        JSON.stringify(leg.raw ?? {}),
      ],
    );
    if (rowCount) n += 1;
  }
  return n;
}

export async function upsertWithdrawals(
  db: pg.Pool,
  legs: Omit<WithdrawLeg, "id">[],
): Promise<number> {
  let n = 0;
  for (const leg of legs) {
    const { rowCount } = await db.query(
      `INSERT INTO exchange_withdrawals (
         exchange, exchange_withdraw_id, asset, amount, fee, fee_asset,
         chain, txid, to_address, status, created_at, updated_at, raw_json
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         to_timestamp($11/1000.0),
         CASE WHEN $12::float8 IS NULL THEN NULL ELSE to_timestamp($12/1000.0) END,
         $13::jsonb
       )
       ON CONFLICT (exchange, exchange_withdraw_id) DO UPDATE SET
         amount = EXCLUDED.amount,
         fee = EXCLUDED.fee,
         fee_asset = EXCLUDED.fee_asset,
         chain = EXCLUDED.chain,
         txid = EXCLUDED.txid,
         to_address = EXCLUDED.to_address,
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at,
         raw_json = EXCLUDED.raw_json`,
      [
        leg.exchange,
        leg.exchange_withdraw_id,
        leg.asset,
        leg.amount,
        leg.fee,
        leg.fee_asset,
        leg.chain,
        leg.txid,
        leg.to_address,
        leg.status,
        leg.created_at,
        leg.updated_at,
        JSON.stringify(leg.raw ?? {}),
      ],
    );
    if (rowCount) n += 1;
  }
  return n;
}

export async function upsertDeposits(
  db: pg.Pool,
  legs: Omit<DepositLeg, "id">[],
): Promise<number> {
  let n = 0;
  for (const leg of legs) {
    const { rowCount } = await db.query(
      `INSERT INTO exchange_deposits (
         exchange, exchange_deposit_id, asset, amount, fee, fee_asset,
         chain, txid, to_address, status, created_at, updated_at, raw_json
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         to_timestamp($11/1000.0),
         CASE WHEN $12::float8 IS NULL THEN NULL ELSE to_timestamp($12/1000.0) END,
         $13::jsonb
       )
       ON CONFLICT (exchange, exchange_deposit_id) DO UPDATE SET
         amount = EXCLUDED.amount,
         fee = EXCLUDED.fee,
         fee_asset = EXCLUDED.fee_asset,
         chain = EXCLUDED.chain,
         txid = EXCLUDED.txid,
         to_address = EXCLUDED.to_address,
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at,
         raw_json = EXCLUDED.raw_json`,
      [
        leg.exchange,
        leg.exchange_deposit_id,
        leg.asset,
        leg.amount,
        leg.fee,
        leg.fee_asset,
        leg.chain,
        leg.txid,
        leg.to_address,
        leg.status,
        leg.created_at,
        leg.updated_at,
        JSON.stringify(leg.raw ?? {}),
      ],
    );
    if (rowCount) n += 1;
  }
  return n;
}

export async function listPollStatuses(db: pg.Pool) {
  const { rows } = await db.query<{
    exchange: string;
    kind: string;
    last_success_at: Date | null;
    last_error: string | null;
    rows_seen: string | number;
  }>(
    `SELECT exchange, kind, last_success_at, last_error, rows_seen
     FROM outcome_poll_state ORDER BY exchange, kind`,
  );
  return rows.map((r) => ({
    exchange: r.exchange,
    kind: r.kind,
    last_success_at: r.last_success_at ? r.last_success_at.getTime() : null,
    last_error: r.last_error,
    rows_seen: Number(r.rows_seen) || 0,
  }));
}
