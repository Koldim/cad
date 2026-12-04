/**
 * Click-priority for board bubbles — rules on top of trust, not ML / $ promise.
 * "Eligible" ≈ worth clicking first among current executable set.
 */
import type { InventoryCoverage } from "./boardInventory.js";
import type { TrustScore } from "./trustScore.js";

export interface ClickPriorityInput {
  trust: TrustScore;
  netPct: number;
  /** Board filter threshold (same as min net). */
  minNetPct: number;
  /** isExecutableSpread — CLEAR + route + net>0 + inventory ok */
  executable: boolean;
  routeOk: boolean;
  inventoryCoverage?: InventoryCoverage | null;
  thin: boolean;
  markers: readonly string[];
}

export interface ClickPriority {
  /** 0–100, higher = click sooner */
  score: number;
  /** Short operator-facing lines (2–4) */
  reasons: string[];
  /** True when this is a sane first-click candidate */
  eligible: boolean;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/**
 * Combine live board state + trust into a single click priority.
 * Does not invent PnL probability for a full round.
 */
export function scoreClickPriority(input: ClickPriorityInput): ClickPriority {
  const reasons: string[] = [];
  let score = input.trust.score;
  const markers = input.markers ?? [];

  const inv = input.inventoryCoverage ?? null;
  const hardInv = inv === "insufficient" || inv === "fee_unknown";
  const eligible =
    input.executable &&
    input.routeOk &&
    input.netPct + 1e-9 >= input.minNetPct &&
    !hardInv;

  if (!eligible) {
    score = Math.min(score, 42);
    if (!input.executable) reasons.push("не в «к исполнению»");
    else if (!input.routeOk) reasons.push("сеть не готова");
    else if (input.netPct < input.minNetPct) reasons.push("net ниже мин. %");
    if (inv === "insufficient") reasons.push("мало USDT на всех биржах");
    if (inv === "fee_unknown") reasons.push("fee добора неизвестен");
  } else {
    reasons.push("к исполнению");
    if (input.trust.band === "high") {
      score += 8;
      reasons.push("доверие высокое");
    } else if (input.trust.band === "mid") {
      score += 3;
    } else {
      score -= 6;
      reasons.push("доверие низкое");
    }

    const edge = input.netPct - input.minNetPct;
    if (edge >= 0.4) {
      score += 6;
      reasons.push(`запас net +${edge.toFixed(2)}п.п.`);
    } else if (edge >= 0.15) {
      score += 3;
    }

    if (inv === "needs_rebalance") {
      score -= 4;
      reasons.push("нужен добор USDT");
    }

    if (input.thin || markers.includes("THIN")) {
      score -= 10;
      reasons.push("тонкий стакан");
    }
    if (markers.includes("GAS_HIGH")) {
      score -= 5;
      reasons.push("газ высокий");
    }
    if (markers.includes("FAST")) {
      score -= 2;
      reasons.push("короткое окно");
    }

    // Surface strongest trust history reasons (already computed).
    for (const r of input.trust.reasons) {
      if (
        r.code === "hist_exec_good" ||
        r.code === "hist_exec_bad" ||
        r.code === "hist_long_false" ||
        r.code === "hist_complete_good" ||
        r.code === "age_late"
      ) {
        reasons.push(r.text);
        if (reasons.length >= 4) break;
      }
    }
  }

  // Dedupe reasons, keep ≤4
  const seen = new Set<string>();
  const uniq: string[] = [];
  for (const r of reasons) {
    if (seen.has(r)) continue;
    seen.add(r);
    uniq.push(r);
    if (uniq.length >= 4) break;
  }

  return {
    score: clamp(Math.round(score), 0, 100),
    reasons: uniq,
    eligible,
  };
}

/** Pick top N eligible ids by priority score (stable by id). */
export function pickTopPriorityIds(
  rows: Array<{ id: string; priority: ClickPriority }>,
  n = 3,
): Map<string, number> {
  const ranked = rows
    .filter((r) => r.priority.eligible)
    .sort((a, b) => {
      const d = b.priority.score - a.priority.score;
      if (d !== 0) return d;
      return a.id.localeCompare(b.id);
    })
    .slice(0, Math.max(0, n));
  const out = new Map<string, number>();
  ranked.forEach((r, i) => out.set(r.id, i + 1));
  return out;
}
