/**
 * Post-round USDT inventory equalize — equal 1/N split across EQUALIZE_EXCHANGES.
 * N is driven by EQUALIZE_EXCHANGES (grows with ExchangeId set).
 */

export type EqualizeExchangeId =
  | "bybit"
  | "gate"
  | "bingx"
  | "okx"
  | "kucoin"
  | "bitunix"
  | "coinw"
  | "phemex"
  | "xt"
  | "blofin";

/** CORE4 cash equalize only — satellites drained / cold. */
export const EQUALIZE_EXCHANGES: readonly EqualizeExchangeId[] = [
  "bybit",
  "gate",
  "bingx",
  "okx",
] as const;

export type EqualizeLegStatus =
  | "planned"
  | "sent"
  | "credited"
  | "failed"
  | "shadow";

export interface EqualizeLeg {
  from: EqualizeExchangeId;
  to: EqualizeExchangeId;
  amount_usdt: number;
  network: string;
  fee_usdt: number | null;
  status: EqualizeLegStatus;
  withdraw_id?: string;
  /** Dest deposit address from dest CEX API (filled in preflight). */
  dest_address?: string | null;
  dest_tag?: string | null;
  /** Exchange-native chain id for withdraw (from dest deposit response). */
  network_raw?: string | null;
  /** Passed isPlausibleDepositAddress. */
  address_ok?: boolean;
  /** Source→dest USDT/network already proven or operator-confirmed in allowlist. */
  proven?: boolean;
  /** Why leg is not live-safe (missing addr / not proven / …). */
  block_reason?: string | null;
}

export interface EqualizePlan {
  total_free_usdt: number;
  targets: Record<EqualizeExchangeId, number>;
  free: Record<EqualizeExchangeId, number>;
  legs: EqualizeLeg[];
  est_fee_usdt: number;
  skipped_reason?: string;
  shadow?: boolean;
  /** Free USDT snapshot at send time (live execute). */
  baselines?: Partial<Record<EqualizeExchangeId, number>>;
  started_at?: number;
}

export interface EqualizePlannerParams {
  free: Partial<Record<EqualizeExchangeId, number>>;
  /** Override venue set (defaults to EQUALIZE_EXCHANGES). */
  exchanges?: readonly EqualizeExchangeId[];
  minDeltaUsdt?: number;
  minLegUsdt?: number;
  maxFeeUsdt?: number;
  maxFeePctOfLeg?: number;
  /**
   * Reserved outside equalize T (not split into 1/N targets).
   * Keeps a fee cushion so venues are not drained to zero.
   */
  feeBufferUsdt?: number;
  /** fee by source exchange (USDT withdraw fee estimate) */
  feeByExchange?: Partial<Record<EqualizeExchangeId, number | null>>;
  network?: string;
  shadow?: boolean;
}

function emptyRecord(
  exchanges: readonly EqualizeExchangeId[],
  fill = 0,
): Record<EqualizeExchangeId, number> {
  const out = {} as Record<EqualizeExchangeId, number>;
  for (const ex of exchanges) out[ex] = fill;
  return out;
}

/**
 * Integer cents split 1/N; remainder +1¢ goes in exchange list order.
 * `exchanges` defaults to EQUALIZE_EXCHANGES (allows selftest of N≠3).
 */
export function splitEqualCents(
  totalCents: number,
  exchanges: readonly EqualizeExchangeId[] = EQUALIZE_EXCHANGES,
): Record<EqualizeExchangeId, number> {
  const n = exchanges.length;
  if (n < 1) return {} as Record<EqualizeExchangeId, number>;
  const base = Math.floor(totalCents / n);
  const rem = ((totalCents % n) + n) % n;
  const out = emptyRecord(exchanges, base);
  for (let i = 0; i < rem; i++) {
    out[exchanges[i]!] += 1;
  }
  return out;
}

export function buildEqualizePlan(params: EqualizePlannerParams): EqualizePlan {
  const exchanges = params.exchanges?.length
    ? params.exchanges
    : EQUALIZE_EXCHANGES;
  const n = exchanges.length;
  const minDelta = params.minDeltaUsdt ?? 10;
  const minLeg = params.minLegUsdt ?? 5;
  const maxFee = params.maxFeeUsdt ?? 3;
  const maxFeePct = params.maxFeePctOfLeg ?? 1;
  const network = params.network ?? "TRC20";

  const free = emptyRecord(exchanges, 0);
  for (const ex of exchanges) {
    free[ex] = Math.max(0, Number(params.free[ex]) || 0);
  }

  const buffer = Math.max(0, Number(params.feeBufferUsdt) || 0);
  const totalRaw = exchanges.reduce((s, ex) => s + free[ex], 0);
  /** Allocatable T = free − fee buffer (buffer not in 1/N targets). */
  const total = Math.max(0, totalRaw - buffer);
  const totalCents = Math.round(total * 100);
  const targetCents = splitEqualCents(totalCents, exchanges);
  const targets = emptyRecord(exchanges, 0);
  for (const ex of exchanges) {
    targets[ex] = targetCents[ex]! / 100;
  }

  const base: EqualizePlan = {
    total_free_usdt: Math.round(totalRaw * 100) / 100,
    targets,
    free: { ...free },
    legs: [],
    est_fee_usdt: 0,
    shadow: params.shadow === true,
  };

  if (n < 2) {
    return { ...base, skipped_reason: "below_min_venues" };
  }

  if (total < n * minLeg) {
    return { ...base, skipped_reason: "below_min_total" };
  }

  const delta = emptyRecord(exchanges, 0);
  for (const ex of exchanges) {
    delta[ex] = free[ex]! - targets[ex]!;
  }

  const maxAbs = Math.max(...exchanges.map((ex) => Math.abs(delta[ex]!)));
  if (maxAbs < minDelta - 1e-9) {
    return { ...base, skipped_reason: "below_threshold" };
  }

  type Node = { ex: EqualizeExchangeId; amt: number };
  const surplus: Node[] = exchanges
    .filter((e) => delta[e]! > 1e-9)
    .map((e) => ({ ex: e, amt: delta[e]! }))
    .sort((a, b) => b.amt - a.amt);
  const deficit: Node[] = exchanges
    .filter((e) => delta[e]! < -1e-9)
    .map((e) => ({ ex: e, amt: -delta[e]! }))
    .sort((a, b) => b.amt - a.amt);

  const legs: EqualizeLeg[] = [];
  let si = 0;
  let di = 0;
  while (si < surplus.length && di < deficit.length) {
    const s = surplus[si]!;
    const d = deficit[di]!;
    const move = Math.min(s.amt, d.amt);
    const amount = Math.floor(move * 100) / 100;
    if (amount < minLeg - 1e-9) {
      if (s.amt <= d.amt) si += 1;
      else di += 1;
      continue;
    }
    const feeRaw = params.feeByExchange?.[s.ex];
    const fee =
      feeRaw != null && Number.isFinite(feeRaw) ? Number(feeRaw) : null;
    if (fee != null) {
      if (fee > maxFee + 1e-9) {
        return { ...base, skipped_reason: "fee_high" };
      }
      if (amount > 0 && (fee / amount) * 100 > maxFeePct + 1e-9) {
        return { ...base, skipped_reason: "fee_pct_high" };
      }
    }
    legs.push({
      from: s.ex,
      to: d.ex,
      amount_usdt: amount,
      network,
      fee_usdt: fee,
      status: params.shadow ? "shadow" : "planned",
    });
    s.amt -= amount;
    d.amt -= amount;
    if (s.amt < minLeg) si += 1;
    if (d.amt < minLeg) di += 1;
  }

  if (!legs.length) {
    return { ...base, skipped_reason: "no_legs" };
  }

  const est = legs.reduce((s, l) => s + (l.fee_usdt ?? 0), 0);
  if (est > maxFee + 1e-9) {
    return { ...base, skipped_reason: "fee_high" };
  }

  return { ...base, legs, est_fee_usdt: est };
}

/** Max share − min share as percent points (0–100). */
export function inventorySkewPct(
  free: Partial<Record<EqualizeExchangeId, number>>,
  exchanges: readonly EqualizeExchangeId[] = EQUALIZE_EXCHANGES,
): number | null {
  const vals = exchanges.map((e) => Math.max(0, Number(free[e]) || 0));
  const t = vals.reduce((a, b) => a + b, 0);
  if (!(t > 0)) return null;
  const shares = vals.map((v) => (v / t) * 100);
  return Math.max(...shares) - Math.min(...shares);
}
