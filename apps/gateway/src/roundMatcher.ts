import { normalizeNetwork } from "@cad/shared";
import type pg from "pg";

const LOOKBACK_MS = 7 * 86_400_000;
const BUY_LOOKBACK_MS = 45 * 60_000;
const SELL_LOOKAHEAD_MS = 45 * 60_000;
const MAX_TRANSIT_MS = 24 * 60 * 60_000;
const AMOUNT_TOL = 0.02; // 2%
const MATCH_EVERY_MS = 60_000;

type WdRow = {
  id: string;
  exchange: string;
  asset: string;
  amount: string;
  fee: string | null;
  chain: string | null;
  txid: string | null;
  status: string;
  created_at: Date;
};

type DepRow = {
  id: string;
  exchange: string;
  asset: string;
  amount: string;
  fee: string | null;
  chain: string | null;
  txid: string | null;
  status: string;
  created_at: Date;
};

type FillRow = {
  id: string;
  exchange: string;
  asset: string;
  side: string;
  qty: string;
  quote_qty: string;
  fee: string;
  executed_at: Date;
};

function num(v: string | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function chainNorm(raw: string | null | undefined): string {
  if (!raw) return "";
  return normalizeNetwork(raw).network;
}

function amountClose(a: number, b: number): boolean {
  const base = Math.max(a, b, 1e-9);
  return Math.abs(a - b) / base <= AMOUNT_TOL || Math.abs(a - b) < 0.5;
}

async function loadClaimed(db: pg.Pool): Promise<{
  wd: Set<string>;
  dep: Set<string>;
  fills: Set<string>;
}> {
  const { rows } = await db.query<{
    withdraw_id: string | null;
    deposit_id: string | null;
    buy_fill_ids: string[] | null;
    sell_fill_ids: string[] | null;
  }>(
    `SELECT withdraw_id, deposit_id, buy_fill_ids, sell_fill_ids FROM round_trips`,
  );
  const wd = new Set<string>();
  const dep = new Set<string>();
  const fills = new Set<string>();
  for (const r of rows) {
    if (r.withdraw_id) wd.add(r.withdraw_id);
    if (r.deposit_id) dep.add(r.deposit_id);
    for (const id of r.buy_fill_ids ?? []) fills.add(id);
    for (const id of r.sell_fill_ids ?? []) fills.add(id);
  }
  return { wd, dep, fills };
}

async function findEpisodeId(
  db: pg.Pool,
  asset: string,
  buyEx: string,
  sellEx: string,
  startedAtMs: number,
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM signal_episodes
     WHERE asset = $1 AND buy_exchange = $2 AND sell_exchange = $3
       AND started_at <= to_timestamp($4 / 1000.0)
       AND (ended_at IS NULL OR ended_at >= to_timestamp($4 / 1000.0) - interval '30 minutes')
     ORDER BY started_at DESC LIMIT 1`,
    [asset, buyEx, sellEx, startedAtMs],
  );
  return rows[0]?.id ?? null;
}

async function pickFills(
  db: pg.Pool,
  exchange: string,
  asset: string,
  side: "buy" | "sell",
  fromMs: number,
  toMs: number,
  targetQty: number,
  claimed: Set<string>,
): Promise<FillRow[]> {
  const { rows } = await db.query<FillRow>(
    `SELECT id, exchange, asset, side, qty, quote_qty, fee, executed_at
     FROM exchange_fills
     WHERE exchange = $1 AND asset = $2 AND side = $3
       AND executed_at >= to_timestamp($4 / 1000.0)
       AND executed_at <= to_timestamp($5 / 1000.0)
     ORDER BY executed_at ASC`,
    [exchange, asset, side, fromMs, toMs],
  );
  const out: FillRow[] = [];
  let sum = 0;
  for (const r of rows) {
    if (claimed.has(r.id)) continue;
    out.push(r);
    sum += num(r.qty);
    if (sum >= targetQty * (1 - AMOUNT_TOL)) break;
  }
  return out;
}

async function insertTrip(
  db: pg.Pool,
  params: {
    status: string;
    confidence: string;
    asset: string;
    buyEx: string;
    sellEx: string;
    network: string | null;
    buyFillIds: string[];
    sellFillIds: string[];
    withdrawId: string;
    depositId: string | null;
    episodeId: string | null;
    spent: number | null;
    received: number | null;
    fees: number | null;
    pnl: number | null;
    factNet: number | null;
    startedAt: Date;
    completedAt: Date | null;
    transitMs: number | null;
    meta: Record<string, unknown>;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO round_trips (
       status, confidence, asset, buy_exchange, sell_exchange, network,
       buy_fill_ids, sell_fill_ids, withdraw_id, deposit_id, episode_id,
       usdt_spent, usdt_received, fees_usdt, pnl_usdt, fact_net_pct,
       started_at, completed_at, transit_ms, match_meta_json
     ) VALUES (
       $1,$2,$3,$4,$5,$6,
       $7::uuid[], $8::uuid[], $9, $10, $11,
       $12,$13,$14,$15,$16,
       $17,$18,$19,$20::jsonb
     )`,
    [
      params.status,
      params.confidence,
      params.asset,
      params.buyEx,
      params.sellEx,
      params.network,
      params.buyFillIds,
      params.sellFillIds,
      params.withdrawId,
      params.depositId,
      params.episodeId,
      params.spent,
      params.received,
      params.fees,
      params.pnl,
      params.factNet,
      params.startedAt,
      params.completedAt,
      params.transitMs,
      JSON.stringify(params.meta),
    ],
  );
}

/** One matcher pass over archived legs → round_trips (skips guided rows). */
export async function runRoundMatcher(db: pg.Pool): Promise<{ matched: number }> {
  const claimed = await loadClaimed(db);
  const since = Date.now() - LOOKBACK_MS;

  const { rows: withdrawals } = await db.query<WdRow>(
    `SELECT id, exchange, asset, amount::text, fee::text, chain, txid, status, created_at
     FROM exchange_withdrawals
     WHERE created_at >= to_timestamp($1 / 1000.0)
       AND status IN ('success', 'confirming')
     ORDER BY created_at ASC`,
    [since],
  );

  const { rows: deposits } = await db.query<DepRow>(
    `SELECT id, exchange, asset, amount::text, fee::text, chain, txid, status, created_at
     FROM exchange_deposits
     WHERE created_at >= to_timestamp($1 / 1000.0)
     ORDER BY created_at ASC`,
    [since],
  );

  let matched = 0;

  for (const w of withdrawals) {
    if (claimed.wd.has(w.id)) continue;
    const wAmt = num(w.amount);
    const wChain = chainNorm(w.chain);
    const wTx = (w.txid ?? "").trim().toLowerCase();
    let dep: DepRow | null = null;
    let confidence: "high" | "medium" = "medium";

    if (wTx) {
      dep =
        deposits.find(
          (d) =>
            !claimed.dep.has(d.id) &&
            d.exchange !== w.exchange &&
            d.asset === w.asset &&
            (d.txid ?? "").trim().toLowerCase() === wTx,
        ) ?? null;
      if (dep) confidence = "high";
    }

    if (!dep) {
      const candidates = deposits.filter((d) => {
        if (claimed.dep.has(d.id)) return false;
        if (d.exchange === w.exchange || d.asset !== w.asset) return false;
        const dt = d.created_at.getTime() - w.created_at.getTime();
        if (dt < -60_000 || dt > MAX_TRANSIT_MS) return false;
        if (wChain && chainNorm(d.chain) && chainNorm(d.chain) !== wChain) {
          return false;
        }
        return amountClose(num(d.amount), wAmt);
      });
      candidates.sort(
        (a, b) =>
          Math.abs(num(a.amount) - wAmt) - Math.abs(num(b.amount) - wAmt) ||
          a.created_at.getTime() - b.created_at.getTime(),
      );
      dep = candidates[0] ?? null;
      confidence = "medium";
    }

    if (!dep) continue;

    // Skip if a guided trip already covers same window (anti double-count)
    const { rows: guidedHit } = await db.query<{ id: string }>(
      `SELECT id FROM round_trips
       WHERE guided_trade_id IS NOT NULL
         AND asset = $1 AND buy_exchange = $2 AND sell_exchange = $3
         AND started_at <= $4::timestamptz + interval '2 hours'
         AND (completed_at IS NULL OR completed_at >= $5::timestamptz - interval '2 hours')
       LIMIT 1`,
      [w.asset, w.exchange, dep.exchange, dep.created_at, w.created_at],
    );
    if (guidedHit[0]) continue;

    const buyFills = await pickFills(
      db,
      w.exchange,
      w.asset,
      "buy",
      w.created_at.getTime() - BUY_LOOKBACK_MS,
      w.created_at.getTime() + 5 * 60_000,
      wAmt,
      claimed.fills,
    );
    const sellFills = await pickFills(
      db,
      dep.exchange,
      dep.asset,
      "sell",
      dep.created_at.getTime() - 5 * 60_000,
      dep.created_at.getTime() + SELL_LOOKAHEAD_MS,
      num(dep.amount),
      claimed.fills,
    );

    const spent = buyFills.reduce((s, f) => s + num(f.quote_qty), 0);
    const received = sellFills.reduce((s, f) => s + num(f.quote_qty), 0);
    const fees =
      buyFills.reduce((s, f) => s + num(f.fee), 0) +
      sellFills.reduce((s, f) => s + num(f.fee), 0) +
      num(w.fee) +
      num(dep.fee);

    let status: string = "in_transit";
    if (buyFills.length && sellFills.length) status = "completed";
    else if (buyFills.length || sellFills.length) status = "partial";

    const pnl =
      status === "completed" && spent > 0 ? received - spent - fees : null;
    const factNet =
      pnl != null && spent > 0 ? (pnl / spent) * 100 : null;
    const startedAt =
      buyFills[0]?.executed_at ?? w.created_at;
    const completedAt =
      status === "completed"
        ? sellFills[sellFills.length - 1]?.executed_at ?? dep.created_at
        : null;
    const transitMs = completedAt
      ? completedAt.getTime() - startedAt.getTime()
      : null;

    const episodeId = await findEpisodeId(
      db,
      w.asset,
      w.exchange,
      dep.exchange,
      startedAt.getTime(),
    );

    try {
      await insertTrip(db, {
        status,
        confidence,
        asset: w.asset,
        buyEx: w.exchange,
        sellEx: dep.exchange,
        network: wChain || chainNorm(dep.chain) || null,
        buyFillIds: buyFills.map((f) => f.id),
        sellFillIds: sellFills.map((f) => f.id),
        withdrawId: w.id,
        depositId: dep.id,
        episodeId,
        spent: spent > 0 ? spent : null,
        received: received > 0 ? received : null,
        fees: fees > 0 ? fees : null,
        pnl,
        factNet,
        startedAt,
        completedAt,
        transitMs,
        meta: {
          rule: confidence === "high" ? "txid" : "amount_chain_time",
          txid: w.txid,
          amount_delta: Math.abs(num(dep.amount) - wAmt),
          withdraw_exchange: w.exchange,
          deposit_exchange: dep.exchange,
        },
      });
      claimed.wd.add(w.id);
      claimed.dep.add(dep.id);
      for (const f of buyFills) claimed.fills.add(f.id);
      for (const f of sellFills) claimed.fills.add(f.id);
      matched++;
    } catch (err) {
      console.warn(
        "[matcher] insert failed",
        err instanceof Error ? err.message : err,
      );
    }
  }

  return { matched };
}

export class RoundMatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly db: pg.Pool) {}

  async start(): Promise<void> {
    await this.tick();
    this.timer = setInterval(() => void this.tick(), MATCH_EVERY_MS);
    console.log("[matcher] round matcher on · every 60s");
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { matched } = await runRoundMatcher(this.db);
      if (matched > 0) {
        console.log(`[matcher] matched ${matched} round(s)`);
      }
    } catch (err) {
      console.error(
        "[matcher] tick failed",
        err instanceof Error ? err.message : err,
      );
    } finally {
      this.running = false;
    }
  }
}
