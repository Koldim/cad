/**
 * Autopilot Eligibility Score (AP2 Advise) — rules, not ML / $ promise.
 * Hard gate: all-in must be strictly positive on working size.
 */
import { inventorySkewPct } from "./equalize.js";

export type AesReason = { code: string; text: string; delta?: number };

export interface AesRouteStats {
  episode_p50_ms: number | null;
  transfer_p50_ms: number | null;
  transfer_n: number;
  completion_rate: number | null;
  burn_rate: number | null;
  flash_rate: number | null;
  trend_slope: number | null;
  few_samples: boolean;
}

export interface AesInput {
  /** All-in net % after fees/depth/rebal/wd on suggested size */
  allInNetPct: number;
  allInNetUsdt: number;
  amountUsdt: number;
  minNetPct: number;
  aesMinScore: number;
  minTransferSamples: number;
  buyExchange: string;
  sellExchange: string;
  freeByExchange: Partial<Record<string, number>>;
  stats: AesRouteStats;
  /** Live markers / thin */
  thin?: boolean;
  routeOk?: boolean;
  /**
   * Age of the *current* board episode (ms), e.g. now − spread.first_seen_at.
   * Learning uses this so a sticky live edge can arm even when hist episode_p50
   * is dragged down by flashes.
   */
  liveEpisodeAgeMs?: number | null;
  /**
   * learning — softer gates to collect live stats on micro capital.
   * strict — production arm rules (default).
   */
  policy?: "learning" | "strict";
  /**
   * CEX withdraw already proven (operator confirmed / completed live wd).
   * Learning: softens transfer-sample chicken-egg so whitelist work can arm.
   */
  cexWithdrawProven?: boolean;
}

export interface AesResult {
  score: number;
  armable: boolean;
  reasons: string[];
  inventory_sink_score: number;
  survival_gap_ms: number | null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/** How much this round would feed a hungry sell venue / drain a fat buy venue. */
export function inventorySinkScore(params: {
  buy: string;
  sell: string;
  freeByExchange: Partial<Record<string, number>>;
}): number {
  const frees = Object.values(params.freeByExchange)
    .map((v) => Number(v) || 0)
    .filter((n) => Number.isFinite(n));
  if (frees.length < 2) return 0;
  const skew = inventorySkewPct(
    Object.fromEntries(
      Object.entries(params.freeByExchange).map(([k, v]) => [k, Number(v) || 0]),
    ) as Record<string, number>,
  );
  if (skew == null || !Number.isFinite(skew)) return 0;
  const vals = Object.entries(params.freeByExchange).map(([ex, v]) => ({
    ex,
    free: Number(v) || 0,
  }));
  const total = vals.reduce((s, x) => s + x.free, 0);
  if (total <= 0) return 0;
  const target = total / vals.length;
  const buy = vals.find((x) => x.ex === params.buy);
  const sell = vals.find((x) => x.ex === params.sell);
  if (!buy || !sell) return 0;
  let score = 0;
  // Sell into below-target (hungry) venue
  if (sell.free < target - 1) score += Math.min(12, ((target - sell.free) / target) * 20);
  // Buy from above-target (fat) venue
  if (buy.free > target + 1) score += Math.min(8, ((buy.free - target) / target) * 12);
  // Penalize draining hungry buy → fat sell
  if (buy.free < target - 1 && sell.free > target + 1) score -= 10;
  return clamp(score, -15, 20);
}

/**
 * Score a candidate. armable=false when all-in ≤ 0 or transfer samples missing
 * (least-bad negative is never armable).
 */
export function scoreAutopilotAes(input: AesInput): AesResult {
  const reasons: string[] = [];
  const learning = input.policy === "learning";
  const sink = inventorySinkScore({
    buy: input.buyExchange,
    sell: input.sellExchange,
    freeByExchange: input.freeByExchange,
  });

  const allInOk =
    input.allInNetUsdt > 0 &&
    input.allInNetPct + 1e-9 >= input.minNetPct &&
    Number.isFinite(input.allInNetPct);

  if (!allInOk) {
    reasons.push(
      input.allInNetUsdt <= 0
        ? `all-in ≤ 0 (${input.allInNetPct.toFixed(2)}%)`
        : `all-in ${input.allInNetPct.toFixed(2)}% < min ${input.minNetPct}%`,
    );
    return {
      score: 0,
      armable: false,
      reasons,
      inventory_sink_score: sink,
      survival_gap_ms: null,
    };
  }

  if (input.routeOk === false) {
    reasons.push("маршрут/сеть не готова");
    return {
      score: 0,
      armable: false,
      reasons,
      inventory_sink_score: sink,
      survival_gap_ms: null,
    };
  }

  const transferN = input.stats.transfer_n;
  const transferP50 = input.stats.transfer_p50_ms;
  const few =
    input.stats.few_samples || transferN < input.minTransferSamples;
  const noTransferOracle = transferN === 0 || transferP50 == null;
  const proven = Boolean(input.cexWithdrawProven);

  // Earn (strict): only arm proven withdraw routes — no exploratory unproven.
  if (!learning && !proven) {
    reasons.push("earn: proven withdraw required");
    return {
      score: clamp(35 + input.allInNetPct * 2, 0, 50),
      armable: false,
      reasons,
      inventory_sink_score: sink,
      survival_gap_ms: null,
    };
  }

  if (noTransferOracle) {
    reasons.push(
      transferN === 0
        ? "нет выборки времени перевода"
        : `мало сэмплов перевода (n=${transferN})`,
    );
    // Strict: hard block. Learning: continue with a conservative synthetic p50
    // so proven routes can collect the first timed sample (chicken-egg otherwise).
    if (!learning) {
      return {
        score: clamp(40 + input.allInNetPct * 2, 0, 55),
        armable: false,
        reasons,
        inventory_sink_score: sink,
        survival_gap_ms: null,
      };
    }
    // Proven whitelist: assume ~4m rail; otherwise conservative 12m.
    reasons.push(
      proven
        ? "обучение: synthetic p50 перевода 4м (proven wd)"
        : "обучение: synthetic p50 перевода 12м",
    );
  }

  // Learning with zero timed samples: synthetic transfer p50 for survival math.
  const transferP50Effective: number =
    transferP50 != null && transferN > 0
      ? transferP50
      : learning
        ? (proven ? 4 : 12) * 60_000
        : (transferP50 as number);

  if (few) {
    reasons.push(
      learning
        ? `обучение: мало сэмплов перевода (n=${transferN})`
        : `мало сэмплов перевода (n=${transferN})`,
    );
    if (!learning) {
      return {
        score: clamp(40 + input.allInNetPct * 2, 0, 55),
        armable: false,
        reasons,
        inventory_sink_score: sink,
        survival_gap_ms:
          input.stats.episode_p50_ms != null && transferP50 != null
            ? input.stats.episode_p50_ms - transferP50
            : null,
      };
    }
  }

  // Learning: prefer live board age so hist flash-p50 does not permanently
  // veto a currently sticky episode.
  const histEp = input.stats.episode_p50_ms;
  const liveAge =
    input.liveEpisodeAgeMs != null &&
    Number.isFinite(input.liveEpisodeAgeMs) &&
    input.liveEpisodeAgeMs > 0
      ? input.liveEpisodeAgeMs
      : null;
  const episodeMsForSurvival =
    learning && liveAge != null
      ? Math.max(liveAge, histEp ?? 0)
      : histEp;

  const survivalGap =
    episodeMsForSurvival != null
      ? episodeMsForSurvival - transferP50Effective
      : null;

  if (survivalGap != null && survivalGap < 0) {
    reasons.push(
      learning
        ? "обучение: эпизод короче p50 перевода"
        : "эпизод короче p50 перевода",
    );
    if (!learning) {
      return {
        score: clamp(35 + input.allInNetPct, 0, 50),
        armable: false,
        reasons,
        inventory_sink_score: sink,
        survival_gap_ms: survivalGap,
      };
    }
  }

  let score = learning ? 50 : 55;
  if (learning) reasons.push("режим обучение");
  reasons.push(`all-in +${input.allInNetPct.toFixed(2)}%`);

  const edge = input.allInNetPct - input.minNetPct;
  if (edge >= 0.4) {
    score += 12;
    reasons.push(`запас +${edge.toFixed(2)}п.п.`);
  } else if (edge >= 0.15) {
    score += 6;
  } else {
    score += 2;
  }

  if (learning && liveAge != null && liveAge >= transferP50Effective) {
    reasons.push("live эпизод ≥ p50 перевода");
  }

  if (survivalGap != null) {
    if (survivalGap > transferP50Effective * 0.5) {
      score += 8;
      reasons.push("survival ok");
    } else if (survivalGap > 0) {
      score += 3;
      reasons.push("survival тонкий");
    }
  } else {
    score -= 4;
    reasons.push("нет episode p50");
  }

  // Learning: softer flash/survival penalties so micro-capital can collect
  // observations (Strict keeps the hard −10).
  const flashPen = learning ? 5 : 10;
  if (input.stats.flash_rate != null && input.stats.flash_rate > 0.45) {
    score -= flashPen;
    reasons.push("часто мигает");
  }

  if (input.stats.completion_rate != null) {
    if (input.stats.completion_rate >= 0.7) {
      score += 6;
      reasons.push("completion↑");
    } else if (input.stats.completion_rate < 0.4) {
      score -= 8;
      reasons.push("completion↓");
    }
  }

  if (input.stats.burn_rate != null && input.stats.burn_rate > 0.35) {
    score -= 12;
    reasons.push("burn высокий");
  }

  if (input.stats.trend_slope != null) {
    if (input.stats.trend_slope < -0.25) {
      score -= 8;
      reasons.push("тренд↓ short");
    } else if (input.stats.trend_slope > 0.2) {
      score += 3;
    }
  }

  if (sink >= 6) {
    score += Math.min(8, Math.round(sink / 2));
    reasons.push("кормит голодную");
  } else if (sink <= -6) {
    score -= 6;
    reasons.push("усугубляет перекос");
  }

  if (input.thin) {
    score -= 10;
    reasons.push("тонкий стакан");
  }

  // Chicken-egg: without timed transfer samples Learning cannot clear aes_min
  // on real edges (~0.4–0.7%). E0: softer Learning penalties (proven cold-start);
  // unproven still penalized; Strict hard-gates above unchanged.
  if (learning && few) score -= proven ? 1 : 4;
  if (learning && noTransferOracle) score -= proven ? 1 : 5;
  if (learning && survivalGap != null && survivalGap < 0) {
    score -= proven ? 1 : 3;
  }

  score = clamp(Math.round(score), 0, 100);
  const armable = score >= input.aesMinScore && allInOk;

  if (!armable && allInOk) {
    reasons.push(`AES ${score} < ${input.aesMinScore}`);
  }

  const seen = new Set<string>();
  const uniq: string[] = [];
  for (const r of reasons) {
    if (seen.has(r)) continue;
    seen.add(r);
    uniq.push(r);
    if (uniq.length >= 5) break;
  }

  return {
    score,
    armable,
    reasons: uniq,
    inventory_sink_score: sink,
    survival_gap_ms: survivalGap,
  };
}
