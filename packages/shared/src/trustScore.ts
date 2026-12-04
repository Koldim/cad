/**
 * Rule-based signal trust (analytics stage 6).
 * Filter noise — not a promise of profit. No ML.
 */

export type TrustBand = "low" | "mid" | "high";

export type TrustReasonCode =
  | "hard_block"
  | "executable"
  | "thin"
  | "stale"
  | "caution"
  | "age_fresh"
  | "age_normal"
  | "age_late"
  | "hist_exec_good"
  | "hist_exec_bad"
  | "hist_complete_good"
  | "hist_long_false"
  | "few_samples"
  | "depth_ok"
  | "fee_high"
  | "below_min_wd";

export interface TrustReason {
  code: TrustReasonCode;
  delta: number;
  text: string;
}

export interface TrustScore {
  score: number;
  band: TrustBand;
  reasons: TrustReason[];
}

/** Historical slice used by the scorer (from /api/analytics/trust-stats). */
export interface TrustAssetStats {
  asset: string;
  episode_count: number;
  executable_pct: number;
  avg_duration_ms: number;
  /** completed rounds / all matched rounds for asset (0–1), null if none */
  completion_rate: number | null;
  round_count: number;
}

export interface TrustPairStats {
  buy_exchange: string;
  sell_exchange: string;
  episode_count: number;
  executable_pct: number;
}

export interface TrustStatsBundle {
  lookback_ms: number;
  as_of: number;
  assets: TrustAssetStats[];
  pairs: TrustPairStats[];
}

export interface ScoreTrustInput {
  /** SpreadMarker strings from SpreadRow.markers */
  markers: readonly string[];
  thin: boolean;
  stale: boolean;
  net_pct: number;
  /** UI threshold episode age band, if any */
  age_band?: "fresh" | "normal" | "late" | null;
  asset: string;
  buy_exchange: string;
  sell_exchange: string;
  stats?: TrustStatsBundle | null;
}

export const TRUST_BAND_RU: Record<TrustBand, string> = {
  low: "низкое",
  mid: "среднее",
  high: "высокое",
};

export const TRUST_BAND_HINT_RU: Record<TrustBand, string> = {
  low: "Похоже на шум или закрытый маршрут — проверяйте depth/сети",
  mid: "Смешанные признаки — смотрите ноги и историю",
  high: "Похоже на рабочий executable-сигнал (не гарантия $)",
};

const HARD = new Set([
  "BLOCK",
  "INSUFFICIENT",
  "WITHDRAW_CLOSED",
  "DEPOSIT_CLOSED",
  "NO_ROUTE",
  "FEE_HIGH",
  "BELOW_MIN_WD",
]);

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function bandOf(score: number): TrustBand {
  if (score >= 65) return "high";
  if (score >= 40) return "mid";
  return "low";
}

function findAsset(
  stats: TrustStatsBundle | null | undefined,
  asset: string,
): TrustAssetStats | null {
  if (!stats) return null;
  const key = asset.toUpperCase();
  return stats.assets.find((a) => a.asset.toUpperCase() === key) ?? null;
}

function findPair(
  stats: TrustStatsBundle | null | undefined,
  buy: string,
  sell: string,
): TrustPairStats | null {
  if (!stats) return null;
  return (
    stats.pairs.find(
      (p) => p.buy_exchange === buy && p.sell_exchange === sell,
    ) ?? null
  );
}

/** Pure scorer — safe to call every bubble frame. */
export function scoreSignalTrust(input: ScoreTrustInput): TrustScore {
  const reasons: TrustReason[] = [];
  let score = 50;
  const push = (code: TrustReasonCode, delta: number, text: string) => {
    score += delta;
    reasons.push({ code, delta, text });
  };

  const markers = input.markers ?? [];
  const hard = markers.some((m) => HARD.has(m));
  if (hard) {
    push("hard_block", -35, "жёсткий блок маршрута / баланса");
  } else if (
    !markers.includes("CAUTION") &&
    !input.thin &&
    !input.stale &&
    !markers.includes("WITHDRAW_UNKNOWN")
  ) {
    push("executable", 15, "маршрут выглядит executable");
  }

  if (input.thin || markers.includes("THIN")) {
    push("thin", -20, "тонкий стакан на reference notional");
  } else if (!hard) {
    push("depth_ok", 5, "глубина без THIN");
  }

  if (input.stale || markers.includes("STALE") || markers.includes("BAL_STALE")) {
    push("stale", -15, "котировки или баланс устарели");
  }

  if (
    markers.includes("CAUTION") ||
    markers.includes("GAS_HIGH") ||
    markers.includes("WITHDRAW_UNKNOWN")
  ) {
    push("caution", -8, "осторожность: fee/gas/сеть неясны");
  }

  if (markers.includes("FEE_HIGH")) {
    push("fee_high", 0, "комиссия сети выше порога (route fee cap)");
  }
  if (markers.includes("BELOW_MIN_WD")) {
    push("below_min_wd", 0, "notional ниже min withdraw сети");
  }

  const age = input.age_band ?? null;
  if (age === "fresh") push("age_fresh", 5, "окно только открылось");
  else if (age === "normal") push("age_normal", 10, "нормальное окно над порогом");
  else if (age === "late") {
    push("age_late", -12, "долго над порогом — чаще ложный долгожитель");
  }

  const assetStats = findAsset(input.stats, input.asset);
  const pairStats = findPair(
    input.stats,
    input.buy_exchange,
    input.sell_exchange,
  );

  const execPct = assetStats?.executable_pct ?? pairStats?.executable_pct;
  const epN = assetStats?.episode_count ?? pairStats?.episode_count ?? 0;

  if (epN > 0 && epN < 5) {
    push("few_samples", -3, `мало истории (n=${epN})`);
  }

  if (execPct != null && epN >= 5) {
    if (execPct >= 60) {
      push(
        "hist_exec_good",
        12,
        `исторически executable ${execPct.toFixed(0)}% (n=${epN})`,
      );
    } else if (execPct < 30) {
      push(
        "hist_exec_bad",
        -15,
        `исторически редко executable ${execPct.toFixed(0)}% (n=${epN})`,
      );
    }
  }

  if (
    assetStats &&
    assetStats.round_count >= 3 &&
    assetStats.completion_rate != null
  ) {
    if (assetStats.completion_rate >= 0.4) {
      push(
        "hist_complete_good",
        10,
        `часто доходил до sell (${(assetStats.completion_rate * 100).toFixed(0)}%)`,
      );
    }
  }

  if (
    assetStats &&
    assetStats.episode_count >= 5 &&
    assetStats.avg_duration_ms >= 12 * 60_000 &&
    assetStats.executable_pct < 40
  ) {
    push(
      "hist_long_false",
      -10,
      "исторически долгожитель без executable",
    );
  }

  score = clamp(Math.round(score), 0, 100);
  if (hard && score > 35) score = 35;

  return { score, band: bandOf(score), reasons };
}

export function trustStatsIndex(bundle: TrustStatsBundle | null | undefined): {
  byAsset: Map<string, TrustAssetStats>;
  byPair: Map<string, TrustPairStats>;
} {
  const byAsset = new Map<string, TrustAssetStats>();
  const byPair = new Map<string, TrustPairStats>();
  if (!bundle) return { byAsset, byPair };
  for (const a of bundle.assets) byAsset.set(a.asset.toUpperCase(), a);
  for (const p of bundle.pairs) {
    byPair.set(`${p.buy_exchange}>${p.sell_exchange}`, p);
  }
  return { byAsset, byPair };
}
