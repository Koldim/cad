/**
 * V0-BG market regime — virtual probe bands → Quiet/Normal/Spike/Toxic/Dead.
 * Port of scripts/backtest_adapt_bakeoff.py classify/apply_regime (mode=bg).
 * Measurement only: does not place orders.
 */
import type { Redis } from "ioredis";

export type RegimeName =
  | "warmup"
  | "quiet"
  | "normal"
  | "spike"
  | "toxic"
  | "toxic_hold"
  | "dead";

export type BgBand = "low" | "mid" | "high";

export type BgProbe = {
  ts: number;
  band: BgBand;
  survived: boolean;
};

export type RegimeState = {
  min_net: number;
  sticky_s: number;
  regime: RegimeName;
  mid_ema: number | null;
  last_chg: number | null;
  toxic_until: number | null;
  probes: BgProbe[];
  updated_at: number;
};

export const BG_BANDS: ReadonlyArray<{ band: BgBand; need: number }> = [
  { band: "low", need: 0.8 },
  { band: "mid", need: 1.0 },
  { band: "high", need: 1.2 },
];

const A_NET = 1.0;
const F_NET = 0.8;
const C_NET = 1.5;
const A_ST = 45;
const F_ST = 30;
const COOLDOWN_MS = 20 * 60_000;
const REGIME_KEY = "autopilot:regime";

function clampNet(n: number): number {
  return Math.round(Math.min(C_NET, Math.max(F_NET, n)) * 100) / 100;
}

function clampSticky(s: number, lo = F_ST): number {
  return Math.max(lo, Math.min(90, Math.round(s)));
}

export function freshRegimeState(): RegimeState {
  return {
    min_net: A_NET,
    sticky_s: A_ST,
    regime: "warmup",
    mid_ema: null,
    last_chg: null,
    toxic_until: null,
    probes: [],
    updated_at: Date.now(),
  };
}

export async function loadRegimeState(redis: Redis): Promise<RegimeState> {
  const raw = await redis.get(REGIME_KEY);
  if (!raw) return freshRegimeState();
  try {
    const j = JSON.parse(raw) as RegimeState;
    if (!Array.isArray(j.probes)) j.probes = [];
    return j;
  } catch {
    return freshRegimeState();
  }
}

export async function saveRegimeState(
  redis: Redis,
  st: RegimeState,
): Promise<void> {
  st.updated_at = Date.now();
  // Keep Redis payload small — probes already pruned to window.
  await redis.set(REGIME_KEY, JSON.stringify(st), "EX", 3 * 3600);
}

export function pruneProbes(
  st: RegimeState,
  now: number,
  windowMin: number,
): void {
  const cut = now - windowMin * 60_000;
  st.probes = st.probes.filter((p) => p.ts >= cut);
  if (st.probes.length > 12_000) {
    st.probes = st.probes.slice(-12_000);
  }
}

type BandStat = { n: number; surv: number | null };

function bandStats(st: RegimeState): Record<BgBand, BandStat> {
  const by: Record<BgBand, number[]> = { low: [], mid: [], high: [] };
  for (const p of st.probes) {
    by[p.band].push(p.survived ? 1 : 0);
  }
  const out = {} as Record<BgBand, BandStat>;
  for (const k of ["low", "mid", "high"] as BgBand[]) {
    const vals = by[k];
    const n = vals.length;
    out[k] = {
      n,
      surv: n ? vals.reduce((a, b) => a + b, 0) / n : null,
    };
  }
  return out;
}

export function classifyRegime(
  stats: Record<BgBand, BandStat>,
  midEma: number | null,
): RegimeName {
  const midN = stats.mid.n;
  const midS = stats.mid.surv;
  const lowN = stats.low.n;
  const lowS = stats.low.surv;
  const highN = stats.high.n;
  const highS = stats.high.surv;
  const total = midN + lowN + highN;
  if (total < 6) return "warmup";

  if (midN >= 5 && midS != null) {
    if (midEma != null && midEma > 0.05 && midS < midEma * 0.7) return "toxic";
    if (midEma == null && midS < 0.22) return "toxic";
  }

  if (highN >= 4 && highS != null) {
    if (midS != null && highS >= midS + 0.1) return "spike";
    if (highS >= 0.45 && highN >= Math.max(4, midN)) return "spike";
  }

  if (lowN <= 2 && midN <= 1 && highN <= 1) return "dead";

  if (lowN >= 5 && lowS != null && lowS >= 0.42) {
    if (midS == null || midS >= 0.28) return "quiet";
  }
  if (midN >= 4 && midS != null) {
    if (midEma != null && midS >= midEma * 1.15) return "quiet";
    if (midS >= 0.5) return "quiet";
  }
  return "normal";
}

export function applyRegime(
  st: RegimeState,
  regime: RegimeName,
  now: number,
): void {
  if (
    st.toxic_until != null &&
    now < st.toxic_until &&
    (regime === "quiet" || regime === "dead" || regime === "normal")
  ) {
    st.regime = "toxic_hold";
    return;
  }
  if (st.last_chg != null && now - st.last_chg < COOLDOWN_MS) {
    st.regime = regime;
    return;
  }

  let nn = st.min_net;
  let ns = st.sticky_s;

  if (regime === "toxic") {
    nn = clampNet(Math.min(C_NET, Math.max(st.min_net + 0.15, 1.15)));
    ns = clampSticky(Math.max(st.sticky_s, 60), 60);
    st.toxic_until = now + 30 * 60_000;
  } else if (regime === "spike") {
    nn = clampNet(st.min_net + 0.1);
    ns = clampSticky(35, 30);
  } else if (regime === "quiet") {
    nn = clampNet(st.min_net - 0.05);
    ns = clampSticky(st.sticky_s - 5, F_ST);
  } else if (regime === "dead") {
    nn = clampNet(F_NET);
    ns = clampSticky(F_ST);
  } else if (regime === "normal") {
    if (Math.abs(st.min_net - A_NET) >= 0.049) {
      nn = clampNet(st.min_net + (st.min_net < A_NET ? 0.05 : -0.05));
    } else {
      nn = A_NET;
    }
    if (st.sticky_s !== A_ST) {
      ns = clampSticky(st.sticky_s + (st.sticky_s < A_ST ? 5 : -5), F_ST);
    } else {
      ns = A_ST;
    }
  }

  if (regime !== "warmup" && (nn !== st.min_net || ns !== st.sticky_s)) {
    st.min_net = nn;
    st.sticky_s = ns;
    st.last_chg = now;
  }
  st.regime = regime;
}

/**
 * Feed one live candidate into BG bands.
 * Survived ≈ edge still at/above need after probe sticky (live age) or hist survival gap.
 */
export function ingestLiveProbe(
  st: RegimeState,
  opts: {
    now: number;
    netPct: number;
    liveAgeMs: number | null;
    probeStickyMs: number;
    survivalGapMs: number | null;
  },
): void {
  const { now, netPct, liveAgeMs, probeStickyMs, survivalGapMs } = opts;
  for (const { band, need } of BG_BANDS) {
    if (netPct + 1e-9 < need) continue;
    let survived = false;
    if (liveAgeMs != null && liveAgeMs >= probeStickyMs) {
      survived = true;
    } else if (
      survivalGapMs != null &&
      survivalGapMs >= probeStickyMs
    ) {
      // Hist: episode lasted longer than sticky after accounting for rail.
      survived = true;
    } else if (liveAgeMs != null && liveAgeMs >= probeStickyMs * 0.6) {
      // Soft: still holding most of sticky window
      survived = netPct >= need - 0.05;
    }
    st.probes.push({ ts: now, band, survived });
  }
}

export function stepRegime(
  st: RegimeState,
  now: number,
  windowMin: number,
): RegimeState {
  pruneProbes(st, now, windowMin);
  const stats = bandStats(st);
  if (stats.mid.surv != null && stats.mid.n >= 4) {
    st.mid_ema =
      st.mid_ema == null
        ? stats.mid.surv
        : 0.92 * st.mid_ema + 0.08 * stats.mid.surv;
  }
  const regime = classifyRegime(stats, st.mid_ema);
  applyRegime(st, regime, now);
  return st;
}

export type RegimePublic = {
  regime: RegimeName;
  min_net: number;
  sticky_s: number;
  mid_ema: number | null;
  probe_n: number;
  updated_at: number;
};

export function toRegimePublic(st: RegimeState): RegimePublic {
  return {
    regime: st.regime,
    min_net: st.min_net,
    sticky_s: st.sticky_s,
    mid_ema: st.mid_ema,
    probe_n: st.probes.length,
    updated_at: st.updated_at,
  };
}
