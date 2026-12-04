/** Episode of a spread staying at/above the board min-net threshold. */

export type AgeBand = "fresh" | "normal" | "late";

export interface ThresholdEpisode {
  spreadId: string;
  thresholdPct: number;
  aboveSince: number;
  peakNetPct: number;
  currentNetPct: number;
  durationMs: number;
  band: AgeBand;
}

/** <90s fresh · <12m normal · else late (operator timing heuristic). */
export function ageBandOf(durationMs: number): AgeBand {
  if (durationMs < 90_000) return "fresh";
  if (durationMs < 12 * 60_000) return "normal";
  return "late";
}

export const AGE_BAND_RU: Record<AgeBand, string> = {
  fresh: "Рано",
  normal: "Нормально",
  late: "Поздно",
};

export const AGE_BAND_HINT_RU: Record<AgeBand, string> = {
  fresh: "Окно только открылось — действовать быстро, если CLEAR",
  normal: "Обычное рабочее окно над порогом",
  late: "Долго держится — чаще ложный маршрут или тонкий стакан, проверьте depth/сети",
};

export function fmtDurationShort(ms: number): string {
  if (!(ms > 0)) return "0с";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}с`;
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}м`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}ч${rm}м` : `${h}ч`;
}

export function fmtDurationLong(ms: number): string {
  if (!(ms > 0)) return "0 с";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} с`;
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h} ч ${rm} мин` : `${h} ч`;
}

function fmtPctPlain(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const t = Math.abs(n) >= 10 ? n.toFixed(1) : n.toFixed(2);
  return t.replace(/\.?0+$/, "") || "0";
}

/** Bubble chip: `4м ≥0.6` */
export function fmtAboveThresholdShort(
  durationMs: number,
  thresholdPct: number,
): string {
  return `${fmtDurationShort(durationMs)} ≥${fmtPctPlain(thresholdPct)}`;
}

/** Drawer/sidebar: `над 0.6%: 4 мин · пик 1.8% · сейчас 1.1%` */
export function fmtAboveThresholdLong(ep: ThresholdEpisode): string {
  const thr = fmtPctPlain(ep.thresholdPct);
  return `над ${thr}%: ${fmtDurationLong(ep.durationMs)} · пик ${fmtPctPlain(ep.peakNetPct)}% · сейчас ${fmtPctPlain(ep.currentNetPct)}%`;
}

/** 0..1 progress inside current band (for ring fill). */
export function ageBandProgress(durationMs: number, band: AgeBand): number {
  if (band === "fresh") return Math.min(1, durationMs / 90_000);
  if (band === "normal") {
    return Math.min(1, Math.max(0, (durationMs - 90_000) / (12 * 60_000 - 90_000)));
  }
  // late: fill saturates over ~45m past normal
  return Math.min(1, Math.max(0, (durationMs - 12 * 60_000) / (45 * 60_000)));
}
