/**
 * MIDAS 2.0 SHIP_HONEST decision pack (stage 4).
 * Shared by shadow and tiny live legs.
 */
import type { SpreadRow } from "@cad/shared";
import type { RegimeName } from "./autopilotRegime.js";

/** Fat BG hybrid bands (no-rail Legs edge %). */
export const SHIP_LEGS_BANDS = [
  { band: "low" as const, need: 0.25 },
  { band: "mid" as const, need: 0.4 },
  { band: "high" as const, need: 0.6 },
];

/** Withdraw fee add-back when board net already subtracted rail. */
export const SHIP_WD_ADD_FALLBACK_PCT = 0.38;

/** Wide gap-fill floor (only if Careful did not take). */
export const SHIP_WIDE_FLOOR = 0.26;
export const SHIP_WIDE_NTN = 220;

/** Mild spike size bump (K5) — not solo aggressive ×1.55. */
export const SHIP_SPIKE_NTN_MULT = 1.25;

/** EXEC SLA target (K6). Honest BT assumes ~12%. */
export const SHIP_ONE_LEG_EXEC_MAX = 0.06;
export const SHIP_ONE_LEG_HONEST = 0.12;

/** Stage-7 size ceiling when profile is SHIP_EXEC (ops: midas2_size_max_usdt). */
export const SHIP_SIZE_EXEC_DEFAULT_USDT = 250;

export type ShipBook = "careful" | "wide";

export type ShipLegsParams = {
  floor: number;
  ntn: number;
  cdMin: number;
  sitout: boolean;
};

export type ShipProfile = "SHIP_HONEST" | "SHIP_EXEC" | "SHIP_WARMUP";

export type ShipOneLegMeter = {
  dual_fill: number;
  one_leg: number;
  none: number;
  takes: number;
  one_leg_rate: number | null;
  profile: ShipProfile;
  note: string;
};

export function shipNetNoRail(s: SpreadRow, ntn: number): number {
  const fee =
    s.withdraw_fee_usdt != null && Number.isFinite(s.withdraw_fee_usdt)
      ? Number(s.withdraw_fee_usdt)
      : null;
  const add =
    fee != null && ntn > 0
      ? (fee / ntn) * 100
      : SHIP_WD_ADD_FALLBACK_PCT;
  return Number(s.net_pct) + add;
}

/** Regime → Careful floor / ntn / cooldown (fat hybrid). */
export function shipLegsParams(regime: RegimeName | string): ShipLegsParams {
  let p: ShipLegsParams;
  switch (regime) {
    case "toxic":
    case "toxic_hold":
      p = { floor: 0.45, ntn: 400, cdMin: 45, sitout: true };
      break;
    case "dead":
      p = { floor: 0.35, ntn: 400, cdMin: 25, sitout: false };
      break;
    case "quiet":
      p = { floor: 0.28, ntn: 750, cdMin: 10, sitout: false };
      break;
    case "spike":
      p = { floor: 0.45, ntn: 1100, cdMin: 10, sitout: false };
      break;
    case "warmup":
      p = { floor: 0.38, ntn: 400, cdMin: 25, sitout: false };
      break;
    default:
      p = { floor: 0.38, ntn: 650, cdMin: 25, sitout: false };
  }
  if (regime === "spike") {
    p = { ...p, ntn: Math.round(p.ntn * SHIP_SPIKE_NTN_MULT) };
  }
  return p;
}

/**
 * traj_gate (K2): reject thin/stale / dying interest barely above floor /
 * gross≪net inconsistency when markers available.
 */
export function shipTrajOk(s: SpreadRow, floor: number): boolean {
  if (s.thin || s.stale) return false;
  const nr = shipNetNoRail(s, 400);
  if (s.interest < 0.15 && nr < floor + 0.05) return false;
  const gross = Number(s.gross_pct);
  const net = Number(s.net_pct);
  if (Number.isFinite(gross) && Number.isFinite(net) && gross + 1e-9 < net) {
    return false;
  }
  // Dying: gross collapsed near/under floor while net looks ok via fee add-back
  if (Number.isFinite(gross) && gross < floor - 0.05 && nr < floor + 0.08) {
    return false;
  }
  return true;
}

/** Classify live fill quality → product profile for size/EXEC path. */
export function shipOneLegMeter(day: {
  dual_fill: number;
  one_leg: number;
  none: number;
}): ShipOneLegMeter {
  const dual = Math.max(0, Number(day.dual_fill) || 0);
  const one = Math.max(0, Number(day.one_leg) || 0);
  const none = Math.max(0, Number(day.none) || 0);
  const takes = dual + one;
  if (takes < 5) {
    return {
      dual_fill: dual,
      one_leg: one,
      none,
      takes,
      one_leg_rate: takes ? one / takes : null,
      profile: "SHIP_WARMUP",
      note: `need ≥5 fills for SLA (have ${takes})`,
    };
  }
  const rate = one / takes;
  if (rate <= SHIP_ONE_LEG_EXEC_MAX) {
    return {
      dual_fill: dual,
      one_leg: one,
      none,
      takes,
      one_leg_rate: rate,
      profile: "SHIP_EXEC",
      note: `one_leg ${(rate * 100).toFixed(1)}% ≤ ${SHIP_ONE_LEG_EXEC_MAX * 100}%`,
    };
  }
  return {
    dual_fill: dual,
    one_leg: one,
    none,
    takes,
    one_leg_rate: rate,
    profile: "SHIP_HONEST",
    note: `one_leg ${(rate * 100).toFixed(1)}% (honest ~${SHIP_ONE_LEG_HONEST * 100}% BT; EXEC needs ≤${SHIP_ONE_LEG_EXEC_MAX * 100}%)`,
  };
}

/**
 * Live-only edge floor (E1.1).
 * Board `nr` already includes taker fees (no-rail). Extra buffer covers IOC
 * adverse + dust; absolute min blocks thin careful takes that day-lost.
 */
export function shipLiveEffectiveFloor(params: {
  bookFloor: number;
  /** Added on top of book floor (percent points). Default 0.10 = 10 bps. */
  liveBufferPct?: number;
  /** Absolute min nr for any live take. Default 0.40. */
  liveMinNr?: number;
}): number {
  const buf = Number.isFinite(params.liveBufferPct as number)
    ? Number(params.liveBufferPct)
    : 0.1;
  const minNr = Number.isFinite(params.liveMinNr as number)
    ? Number(params.liveMinNr)
    : 0.4;
  return Math.max(params.bookFloor + Math.max(0, buf), Math.max(0, minNr));
}

/**
 * Stage 7 size ladder: raise quote cap only when live SLA is SHIP_EXEC.
 * WARMUP / HONEST stay on smoke_max; EXEC uses max(smoke, size_max).
 * E1.3: red day pnl (≥3 takes) keeps smoke lock even if EXEC SLA green.
 */
export function shipSizeCapUsdt(params: {
  profile: ShipProfile;
  smokeMaxUsdt: number;
  sizeMaxUsdt: number;
  dayPnlUsdt?: number | null;
  dayTakes?: number;
}): { cap_usdt: number; unlocked: boolean; note: string } {
  const smoke = Math.max(0, Number(params.smokeMaxUsdt) || 0);
  const size = Math.max(0, Number(params.sizeMaxUsdt) || 0);
  const execCap = Math.max(smoke, size);
  const takes = Math.max(0, Number(params.dayTakes) || 0);
  const pnl = Number(params.dayPnlUsdt);
  if (takes >= 3 && Number.isFinite(pnl) && pnl < 0) {
    return {
      cap_usdt: smoke,
      unlocked: false,
      note: `day pnl $${pnl.toFixed(2)} red → smoke ≤$${Math.round(smoke)}`,
    };
  }
  if (params.profile === "SHIP_EXEC" && execCap > smoke + 1e-9) {
    return {
      cap_usdt: execCap,
      unlocked: true,
      note: `EXEC size ≤$${Math.round(execCap)}`,
    };
  }
  return {
    cap_usdt: smoke,
    unlocked: false,
    note:
      params.profile === "SHIP_EXEC"
        ? `EXEC · size_max≤smoke → $${Math.round(smoke)}`
        : `${params.profile} · smoke ≤$${Math.round(smoke)}`,
  };
}

/**
 * Soft rail_fuel observe (K3): signal when inv below target band.
 * Does not move funds — ops/transfer is separate go.
 */
export function shipRailFuelSignal(params: {
  invFrac: number | null;
  targetFrac?: number;
}): { needed: boolean; note: string } {
  const target = params.targetFrac ?? 0.4;
  const inv = params.invFrac;
  if (inv == null) return { needed: false, note: "inv unknown" };
  if (inv < target - 0.08) {
    return {
      needed: true,
      note: `rail_fuel observe: inv ${(inv * 100).toFixed(1)}% < target ${((target - 0.08) * 100).toFixed(0)}% band`,
    };
  }
  return { needed: false, note: "float band ok" };
}
