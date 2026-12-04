/**
 * Autopilot rolling metrics helpers (AP1) — no pair hardcoding.
 */

export type AutopilotMetricKey = {
  asset?: string;
  buy?: string;
  sell?: string;
  network?: string;
};

/** Hierarchy for fallback when n < minSamples. */
export function metricKeyFallbacks(key: AutopilotMetricKey): AutopilotMetricKey[] {
  const asset = key.asset?.toUpperCase();
  const buy = key.buy?.toLowerCase();
  const sell = key.sell?.toLowerCase();
  const network = key.network?.toLowerCase();
  const out: AutopilotMetricKey[] = [];
  if (asset && buy && sell && network) out.push({ asset, buy, sell, network });
  if (buy && sell && network) out.push({ buy, sell, network });
  if (network) out.push({ network });
  out.push({});
  return out;
}

export function metricKeyId(key: AutopilotMetricKey): string {
  const a = key.asset?.toUpperCase() ?? "*";
  const b = key.buy?.toLowerCase() ?? "*";
  const s = key.sell?.toLowerCase() ?? "*";
  const n = key.network?.toLowerCase() ?? "*";
  return `${a}|${b}|${s}|${n}`;
}

/** Linear percentile (0–1). Empty → null. */
export function percentile(sortedAsc: number[], p: number): number | null {
  if (!sortedAsc.length) return null;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const clamped = Math.max(0, Math.min(1, p));
  const idx = (sortedAsc.length - 1) * clamped;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo]!;
  const w = idx - lo;
  return sortedAsc[lo]! * (1 - w) + sortedAsc[hi]! * w;
}

export function slopeShortVsLong(
  shortMedian: number | null,
  longMedian: number | null,
): number | null {
  if (shortMedian == null || longMedian == null) return null;
  if (!Number.isFinite(shortMedian) || !Number.isFinite(longMedian)) return null;
  if (Math.abs(longMedian) < 1e-12) return shortMedian === 0 ? 0 : null;
  return (shortMedian - longMedian) / Math.abs(longMedian);
}

/** Idle disarm presets (min) for quick picks. Stepper allows any 10-min step 30–720. */
export const AUTOPILOT_IDLE_TIMEOUTS_MIN = [
  30, 60, 120, 180, 360, 720,
] as const;
export type AutopilotIdleTimeoutMin = number;

export const AUTOPILOT_IDLE_MIN = 30;
export const AUTOPILOT_IDLE_MAX = 720;
export const AUTOPILOT_IDLE_STEP = 10;

export type AutopilotMode = "off" | "advise" | "armed" | "halt";

/** learning = softer arm for micro-capital stats; strict = production gates. */
export type AutopilotPolicy = "learning" | "strict";

export function parseAutopilotMode(v: unknown): AutopilotMode {
  if (v === "advise" || v === "armed" || v === "halt" || v === "off") return v;
  return "off";
}

export function parseAutopilotPolicy(v: unknown): AutopilotPolicy {
  if (v === "strict" || v === "learning") return v;
  return "learning";
}

/** Accept 30–720 in 10-minute steps (shell stepper). Unknown → 60. */
export function parseAutopilotIdleTimeoutMin(v: unknown): AutopilotIdleTimeoutMin {
  const n = Number(v);
  if (!Number.isFinite(n)) return 60;
  const rounded = Math.round(n / AUTOPILOT_IDLE_STEP) * AUTOPILOT_IDLE_STEP;
  if (rounded < AUTOPILOT_IDLE_MIN || rounded > AUTOPILOT_IDLE_MAX) return 60;
  return rounded;
}
