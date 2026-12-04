import type {
  DepositLeg,
  FillLeg,
  OutcomeExchangeId,
  RoundTrip,
  WithdrawLeg,
} from "@cad/shared";
import type pg from "pg";

function num(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseEx(v: unknown): OutcomeExchangeId | undefined {
  if (
    v === "bybit" ||
    v === "gate" ||
    v === "bingx" ||
    v === "okx"
  )
    return v;
  return undefined;
}

export type OutcomeListFilters = {
  fromMs?: number;
  toMs?: number;
  exchange?: OutcomeExchangeId;
  asset?: string;
  limit?: number;
  offset?: number;
};

function pageLimit(limit?: number, max = 200): number {
  const n = limit != null && Number.isFinite(limit) ? Math.floor(limit) : 50;
  return Math.max(1, Math.min(max, n));
}

export async function listFills(
  db: pg.Pool,
  f: OutcomeListFilters,
): Promise<{ items: FillLeg[]; total: number }> {
  const where: string[] = ["TRUE"];
  const params: unknown[] = [];
  let i = 1;
  if (f.fromMs != null) {
    where.push(`executed_at >= to_timestamp($${i++}/1000.0)`);
    params.push(f.fromMs);
  }
  if (f.toMs != null) {
    where.push(`executed_at <= to_timestamp($${i++}/1000.0)`);
    params.push(f.toMs);
  }
  if (f.exchange) {
    where.push(`exchange = $${i++}`);
    params.push(f.exchange);
  }
  if (f.asset) {
    where.push(`asset = $${i++}`);
    params.push(f.asset.toUpperCase());
  }
  const whereSql = where.join(" AND ");
  const { rows: countRows } = await db.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM exchange_fills WHERE ${whereSql}`,
    params,
  );
  const limit = pageLimit(f.limit);
  const offset = Math.max(0, Math.floor(f.offset ?? 0));
  const { rows } = await db.query(
    `SELECT * FROM exchange_fills WHERE ${whereSql}
     ORDER BY executed_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset],
  );
  return {
    total: Number(countRows[0]?.c ?? 0),
    items: rows.map((r) => ({
      id: r.id as string,
      exchange: r.exchange as OutcomeExchangeId,
      exchange_trade_id: r.exchange_trade_id as string,
      order_id: (r.order_id as string) ?? null,
      symbol: r.symbol as string,
      asset: r.asset as string,
      side: r.side as "buy" | "sell",
      price: num(r.price as string) ?? 0,
      qty: num(r.qty as string) ?? 0,
      quote_qty: num(r.quote_qty as string) ?? 0,
      fee: num(r.fee as string) ?? 0,
      fee_asset: (r.fee_asset as string) ?? null,
      is_maker: r.is_maker as boolean | null,
      executed_at: (r.executed_at as Date).getTime(),
    })),
  };
}

export async function listWithdrawals(
  db: pg.Pool,
  f: OutcomeListFilters,
): Promise<{ items: WithdrawLeg[]; total: number }> {
  const where: string[] = ["TRUE"];
  const params: unknown[] = [];
  let i = 1;
  if (f.fromMs != null) {
    where.push(`created_at >= to_timestamp($${i++}/1000.0)`);
    params.push(f.fromMs);
  }
  if (f.toMs != null) {
    where.push(`created_at <= to_timestamp($${i++}/1000.0)`);
    params.push(f.toMs);
  }
  if (f.exchange) {
    where.push(`exchange = $${i++}`);
    params.push(f.exchange);
  }
  if (f.asset) {
    where.push(`asset = $${i++}`);
    params.push(f.asset.toUpperCase());
  }
  const whereSql = where.join(" AND ");
  const { rows: countRows } = await db.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM exchange_withdrawals WHERE ${whereSql}`,
    params,
  );
  const limit = pageLimit(f.limit);
  const offset = Math.max(0, Math.floor(f.offset ?? 0));
  const { rows } = await db.query(
    `SELECT * FROM exchange_withdrawals WHERE ${whereSql}
     ORDER BY created_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset],
  );
  return {
    total: Number(countRows[0]?.c ?? 0),
    items: rows.map((r) => ({
      id: r.id as string,
      exchange: r.exchange as OutcomeExchangeId,
      exchange_withdraw_id: r.exchange_withdraw_id as string,
      asset: r.asset as string,
      amount: num(r.amount as string) ?? 0,
      fee: num(r.fee as string | null),
      fee_asset: (r.fee_asset as string) ?? null,
      chain: (r.chain as string) ?? null,
      txid: (r.txid as string) ?? null,
      to_address: (r.to_address as string) ?? null,
      status: r.status as WithdrawLeg["status"],
      created_at: (r.created_at as Date).getTime(),
      updated_at: r.updated_at ? (r.updated_at as Date).getTime() : null,
    })),
  };
}

export async function listDeposits(
  db: pg.Pool,
  f: OutcomeListFilters,
): Promise<{ items: DepositLeg[]; total: number }> {
  const where: string[] = ["TRUE"];
  const params: unknown[] = [];
  let i = 1;
  if (f.fromMs != null) {
    where.push(`created_at >= to_timestamp($${i++}/1000.0)`);
    params.push(f.fromMs);
  }
  if (f.toMs != null) {
    where.push(`created_at <= to_timestamp($${i++}/1000.0)`);
    params.push(f.toMs);
  }
  if (f.exchange) {
    where.push(`exchange = $${i++}`);
    params.push(f.exchange);
  }
  if (f.asset) {
    where.push(`asset = $${i++}`);
    params.push(f.asset.toUpperCase());
  }
  const whereSql = where.join(" AND ");
  const { rows: countRows } = await db.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM exchange_deposits WHERE ${whereSql}`,
    params,
  );
  const limit = pageLimit(f.limit);
  const offset = Math.max(0, Math.floor(f.offset ?? 0));
  const { rows } = await db.query(
    `SELECT * FROM exchange_deposits WHERE ${whereSql}
     ORDER BY created_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset],
  );
  return {
    total: Number(countRows[0]?.c ?? 0),
    items: rows.map((r) => ({
      id: r.id as string,
      exchange: r.exchange as OutcomeExchangeId,
      exchange_deposit_id: r.exchange_deposit_id as string,
      asset: r.asset as string,
      amount: num(r.amount as string) ?? 0,
      fee: num(r.fee as string | null),
      fee_asset: (r.fee_asset as string) ?? null,
      chain: (r.chain as string) ?? null,
      txid: (r.txid as string) ?? null,
      to_address: (r.to_address as string) ?? null,
      status: r.status as DepositLeg["status"],
      created_at: (r.created_at as Date).getTime(),
      updated_at: r.updated_at ? (r.updated_at as Date).getTime() : null,
    })),
  };
}

export async function listRoundTrips(
  db: pg.Pool,
  f: OutcomeListFilters,
): Promise<{ items: RoundTrip[]; total: number }> {
  const where: string[] = ["TRUE"];
  const params: unknown[] = [];
  let i = 1;
  if (f.fromMs != null) {
    where.push(`started_at >= to_timestamp($${i++}/1000.0)`);
    params.push(f.fromMs);
  }
  if (f.toMs != null) {
    where.push(`started_at <= to_timestamp($${i++}/1000.0)`);
    params.push(f.toMs);
  }
  if (f.asset) {
    where.push(`asset = $${i++}`);
    params.push(f.asset.toUpperCase());
  }
  const whereSql = where.join(" AND ");
  const { rows: countRows } = await db.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM round_trips WHERE ${whereSql}`,
    params,
  );
  const limit = pageLimit(f.limit);
  const offset = Math.max(0, Math.floor(f.offset ?? 0));
  const { rows } = await db.query(
    `SELECT * FROM round_trips WHERE ${whereSql}
     ORDER BY started_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset],
  );
  return {
    total: Number(countRows[0]?.c ?? 0),
    items: rows.map((r) => ({
      id: r.id as string,
      status: r.status as RoundTrip["status"],
      confidence: r.confidence as RoundTrip["confidence"],
      asset: r.asset as string,
      buy_exchange: r.buy_exchange as OutcomeExchangeId,
      sell_exchange: r.sell_exchange as OutcomeExchangeId,
      network: (r.network as string) ?? null,
      buy_fill_ids: (r.buy_fill_ids as string[]) ?? [],
      sell_fill_ids: (r.sell_fill_ids as string[]) ?? [],
      withdraw_id: (r.withdraw_id as string) ?? null,
      deposit_id: (r.deposit_id as string) ?? null,
      episode_id: (r.episode_id as string) ?? null,
      usdt_spent: num(r.usdt_spent as string | null),
      usdt_received: num(r.usdt_received as string | null),
      fees_usdt: num(r.fees_usdt as string | null),
      pnl_usdt: num(r.pnl_usdt as string | null),
      fact_net_pct: num(r.fact_net_pct as string | null),
      started_at: (r.started_at as Date).getTime(),
      completed_at: r.completed_at ? (r.completed_at as Date).getTime() : null,
      transit_ms: num(r.transit_ms as string | null),
      operator_tag: (r.operator_tag as RoundTrip["operator_tag"]) ?? null,
      match_meta:
        typeof r.match_meta_json === "string"
          ? (JSON.parse(r.match_meta_json as string) as Record<string, unknown>)
          : ((r.match_meta_json as Record<string, unknown>) ?? {}),
    })),
  };
}

export async function outcomeCounts(db: pg.Pool) {
  const q = async (table: string) => {
    const { rows } = await db.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ${table}`,
    );
    return Number(rows[0]?.c ?? 0);
  };
  return {
    fills: await q("exchange_fills"),
    withdrawals: await q("exchange_withdrawals"),
    deposits: await q("exchange_deposits"),
    round_trips: await q("round_trips"),
  };
}

export async function listIngestStatus(db: pg.Pool) {
  const { rows } = await db.query(
    `SELECT exchange, kind, last_success_at, last_error, rows_seen
     FROM outcome_poll_state ORDER BY exchange, kind`,
  );
  return rows.map((r) => ({
    exchange: r.exchange as string,
    kind: r.kind as string,
    last_success_at: r.last_success_at
      ? (r.last_success_at as Date).getTime()
      : null,
    last_error: (r.last_error as string) ?? null,
    rows_seen: Number(r.rows_seen) || 0,
  }));
}

export function parseOutcomeFilters(q: Record<string, unknown>): OutcomeListFilters {
  const fromMs = q.from != null ? Number(q.from) : undefined;
  const toMs = q.to != null ? Number(q.to) : undefined;
  return {
    fromMs: Number.isFinite(fromMs) ? fromMs : undefined,
    toMs: Number.isFinite(toMs) ? toMs : undefined,
    exchange: parseEx(q.exchange),
    asset: typeof q.asset === "string" ? q.asset : undefined,
    limit: q.limit != null ? Number(q.limit) : undefined,
    offset: q.offset != null ? Number(q.offset) : undefined,
  };
}
