/**
 * MIDAS 2.0 Legs — pure accounting (no I/O).
 * R1 one_leg PnL, R2 fee to USDT, R4 per-leg diag.
 *
 * - Fees normalized to USDT using `feeAsset` from the venue (not raw feeUsdt).
 * - Unknown fee currency → estimate LEG_FEE_EST_RATE × notional and flag `fee_est`.
 * - `pnl_usdt` stays dual-only (UI KPI "arb"). `one_leg_pnl_usdt` is separate.
 *   Size guard uses `totalLegsPnl(day)` = dual + one_leg.
 */
import type { SpotOrder } from "./spot/types.js";

/** Fallback taker fee when venue fee currency is unknown (calibrate from real fills). */
export const LEG_FEE_EST_RATE = 0.001;

const QUOTE_ASSETS = new Set(["USDT", "USDC", "USD"]);

export type LegsDayStats = {
  ymd: string;
  dual_fill: number;
  one_leg: number;
  none: number;
  hedge_ok: number;
  hedge_fail: number;
  /** Dual-leg realized PnL (UI KPI "arb"). */
  pnl_usdt: number;
  /** One-leg realized PnL incl. hedge (R1). */
  one_leg_pnl_usdt: number;
  /** One-leg rounds with no hedge — exposure left open (PnL unknown). */
  one_leg_open_n: number;
  /** Rounds where at least one fee used the estimate (R2). */
  fee_est_n: number;
  /** Leg-level failures (R4): which leg did not fill. */
  fail_buy: number;
  fail_sell: number;
  /** Top error texts (capped). */
  err_top: Record<string, number>;
  updated_at: number;
};

export type LegsOutcome =
  | {
      kind: "dual_fill";
      buy: SpotOrder;
      sell: SpotOrder;
      pnl_usdt: number | null;
      fee_est: boolean;
      limit_buy: number | null;
      limit_sell: number | null;
      elapsed_ms: number;
    }
  | {
      kind: "one_leg";
      filled: "buy" | "sell";
      order: SpotOrder;
      other_err: string | null;
      hedge: SpotOrder | null;
      hedge_err: string | null;
      pnl_usdt: number | null;
      fee_est: boolean;
      limit_buy: number | null;
      limit_sell: number | null;
      elapsed_ms: number;
    }
  | {
      kind: "none";
      buy_err: string | null;
      sell_err: string | null;
      limit_buy: number | null;
      limit_sell: number | null;
      elapsed_ms: number;
    };

const ERR_KEY_MAX = 80;
const ERR_TOP_MAX_KEYS = 12;

export function emptyLegsDay(ymd: string): LegsDayStats {
  return {
    ymd,
    dual_fill: 0,
    one_leg: 0,
    none: 0,
    hedge_ok: 0,
    hedge_fail: 0,
    pnl_usdt: 0,
    one_leg_pnl_usdt: 0,
    one_leg_open_n: 0,
    fee_est_n: 0,
    fail_buy: 0,
    fail_sell: 0,
    err_top: {},
    updated_at: Date.now(),
  };
}

/** Old Redis JSON (before R1/R4) lacks new fields — fill defaults. */
export function normalizeLegsDay(raw: unknown, ymd: string): LegsDayStats {
  const base = emptyLegsDay(ymd);
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Partial<LegsDayStats>;
  const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const err: Record<string, number> = {};
  if (r.err_top && typeof r.err_top === "object") {
    for (const [k, v] of Object.entries(r.err_top)) err[k] = num(v);
  }
  return {
    ymd,
    dual_fill: num(r.dual_fill),
    one_leg: num(r.one_leg),
    none: num(r.none),
    hedge_ok: num(r.hedge_ok),
    hedge_fail: num(r.hedge_fail),
    pnl_usdt: num(r.pnl_usdt),
    one_leg_pnl_usdt: num(r.one_leg_pnl_usdt),
    one_leg_open_n: num(r.one_leg_open_n),
    fee_est_n: num(r.fee_est_n),
    fail_buy: num(r.fail_buy),
    fail_sell: num(r.fail_sell),
    err_top: err,
    updated_at: num(r.updated_at) || base.updated_at,
  };
}

/** Dual + one_leg realized PnL — used by the size ladder red-day guard. */
export function totalLegsPnl(day: Pick<LegsDayStats, "pnl_usdt" | "one_leg_pnl_usdt">): number {
  return (Number(day.pnl_usdt) || 0) + (Number(day.one_leg_pnl_usdt) || 0);
}

/** Notional paid (buy) or received (sell) in quote currency. */
export function legCostUsdt(o: SpotOrder): number {
  if (o.cumExecValue > 0) return o.cumExecValue;
  if (o.avgPrice > 0 && o.filledQty > 0) return o.avgPrice * o.filledQty;
  return 0;
}

function legPx(o: SpotOrder): number {
  if (o.avgPrice > 0) return o.avgPrice;
  if (o.filledQty > 0 && o.cumExecValue > 0) return o.cumExecValue / o.filledQty;
  return 0;
}

export type LegFee = { usdt: number; estimated: boolean };

/**
 * Fee of one leg in USDT.
 * - quote currency (USDT/USDC/USD) → as is
 * - base currency → fee × execution price
 * - unknown / other coin → LEG_FEE_EST_RATE × notional, estimated=true
 */
export function legFeeUsdt(o: SpotOrder, baseAsset: string): LegFee {
  const rawRaw = Number.isFinite(o.feeRaw as number) ? (o.feeRaw as number) : o.feeUsdt;
  const raw = Math.abs(Number(rawRaw) || 0);
  const asset = String(o.feeAsset ?? "").trim().toUpperCase();
  if (asset && QUOTE_ASSETS.has(asset)) return { usdt: raw, estimated: false };
  if (asset && asset === baseAsset.trim().toUpperCase()) {
    const px = legPx(o);
    if (px > 0) return { usdt: raw * px, estimated: false };
  }
  return { usdt: LEG_FEE_EST_RATE * legCostUsdt(o), estimated: true };
}

/** Dual-leg realized PnL: sell proceeds − buy cost − both fees. */
export function dualLegPnl(
  buy: SpotOrder,
  sell: SpotOrder,
  baseAsset: string,
): { pnl: number | null; estimated: boolean } {
  const buyCost = legCostUsdt(buy);
  const sellProceeds = legCostUsdt(sell);
  if (buyCost <= 0 || sellProceeds <= 0) return { pnl: null, estimated: false };
  const fb = legFeeUsdt(buy, baseAsset);
  const fs = legFeeUsdt(sell, baseAsset);
  return {
    pnl: sellProceeds - buyCost - fb.usdt - fs.usdt,
    estimated: fb.estimated || fs.estimated,
  };
}

/**
 * One-leg realized PnL after hedge.
 * filled=sell: sold base @ first, bought back @ hedge → proceeds − cover − fees.
 * filled=buy: bought base @ first, sold @ hedge → proceeds − cost − fees.
 *   Hedge sells ~99.8% of the buy qty (dust residual). Cost/fee of the first
 *   leg are scaled to the hedged share; the residual stays as open inventory
 *   (not realized, not in PnL).
 * No hedge → null (exposure open, not realized).
 */
export function oneLegPnl(
  filled: "buy" | "sell",
  first: SpotOrder,
  hedge: SpotOrder | null,
  baseAsset: string,
): { pnl: number | null; estimated: boolean } {
  if (!hedge) return { pnl: null, estimated: false };
  const hedgeCost = legCostUsdt(hedge);
  const firstCost = legCostUsdt(first);
  if (hedgeCost <= 0 || firstCost <= 0) return { pnl: null, estimated: false };
  const ff = legFeeUsdt(first, baseAsset);
  const fh = legFeeUsdt(hedge, baseAsset);
  if (filled === "sell") {
    return {
      pnl: firstCost - hedgeCost - ff.usdt - fh.usdt,
      estimated: ff.estimated || fh.estimated,
    };
  }
  const ratio =
    first.filledQty > 0 && hedge.filledQty > 0
      ? Math.min(1, hedge.filledQty / first.filledQty)
      : 1;
  return {
    pnl: hedgeCost - firstCost * ratio - ff.usdt * ratio - fh.usdt,
    estimated: ff.estimated || fh.estimated,
  };
}

function addErr(day: LegsDayStats, text: string | null | undefined): void {
  if (!text) return;
  const key = String(text).slice(0, ERR_KEY_MAX);
  if (!(key in day.err_top) && Object.keys(day.err_top).length >= ERR_TOP_MAX_KEYS) return;
  day.err_top[key] = (day.err_top[key] ?? 0) + 1;
}

/**
 * Apply one finished round to the day counters (mutates + returns `day`).
 * Pure: caller persists to Redis.
 */
export function applyLegsOutcome(
  day: LegsDayStats,
  outcome: LegsOutcome,
): LegsDayStats {
  day.updated_at = Date.now();
  if (outcome.kind === "dual_fill") {
    day.dual_fill += 1;
    if (outcome.pnl_usdt != null) day.pnl_usdt += outcome.pnl_usdt;
    if (outcome.fee_est) day.fee_est_n += 1;
    return day;
  }
  if (outcome.kind === "one_leg") {
    day.one_leg += 1;
    if (outcome.hedge) day.hedge_ok += 1;
    else if (outcome.hedge_err) day.hedge_fail += 1;
    if (outcome.pnl_usdt != null) day.one_leg_pnl_usdt += outcome.pnl_usdt;
    else day.one_leg_open_n += 1;
    if (outcome.fee_est) day.fee_est_n += 1;
    // filled buy → sell leg failed; filled sell → buy leg failed
    if (outcome.filled === "buy") day.fail_sell += 1;
    else day.fail_buy += 1;
    addErr(day, outcome.other_err);
    return day;
  }
  day.none += 1;
  if (outcome.buy_err) day.fail_buy += 1;
  if (outcome.sell_err) day.fail_sell += 1;
  addErr(day, outcome.buy_err);
  addErr(day, outcome.sell_err);
  return day;
}
