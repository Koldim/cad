/** Run: node --import tsx packages/shared/src/autopilotAes.selftest.ts */
import { inventorySinkScore, scoreAutopilotAes } from "./autopilotAes.js";
import { percentile, parseAutopilotIdleTimeoutMin } from "./autopilotMetrics.js";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

const emptyStats = {
  episode_p50_ms: 600_000,
  transfer_p50_ms: 180_000,
  transfer_n: 12,
  completion_rate: 0.8,
  burn_rate: 0.1,
  flash_rate: 0.2,
  trend_slope: 0,
  few_samples: false,
};

const neg = scoreAutopilotAes({
  allInNetPct: -0.9,
  allInNetUsdt: -0.45,
  amountUsdt: 50,
  minNetPct: 0,
  aesMinScore: 70,
  minTransferSamples: 8,
  buyExchange: "bybit",
  sellExchange: "gate",
  freeByExchange: { bybit: 100, gate: 100, bingx: 100, okx: 100 },
  stats: emptyStats,
  routeOk: true,
});
assert(!neg.armable && neg.score === 0, "least-bad negative must not arm");

const pos = scoreAutopilotAes({
  allInNetPct: 0.55,
  allInNetUsdt: 0.55,
  amountUsdt: 100,
  minNetPct: 0,
  aesMinScore: 70,
  minTransferSamples: 8,
  buyExchange: "bybit",
  sellExchange: "gate",
  freeByExchange: {
    bybit: 150,
    gate: 40,
    bingx: 100,
    okx: 100,
  },
  stats: emptyStats,
  routeOk: true,
  cexWithdrawProven: true,
});
assert(pos.armable, "positive all-in with samples should arm");
assert(pos.inventory_sink_score > 0, "hungry gate should boost sink");

const earnUnproven = scoreAutopilotAes({
  allInNetPct: 0.9,
  allInNetUsdt: 0.9,
  amountUsdt: 100,
  minNetPct: 0,
  aesMinScore: 70,
  minTransferSamples: 8,
  buyExchange: "bybit",
  sellExchange: "gate",
  freeByExchange: { bybit: 100, gate: 100, bingx: 100, okx: 100 },
  stats: emptyStats,
  routeOk: true,
  policy: "strict",
  cexWithdrawProven: false,
});
assert(!earnUnproven.armable, "earn/strict must not arm unproven withdraw");

const noSamples = scoreAutopilotAes({
  allInNetPct: 1.2,
  allInNetUsdt: 1.2,
  amountUsdt: 100,
  minNetPct: 0,
  aesMinScore: 70,
  minTransferSamples: 8,
  buyExchange: "bybit",
  sellExchange: "gate",
  freeByExchange: { bybit: 100, gate: 100, bingx: 100, okx: 100 },
  stats: { ...emptyStats, transfer_n: 0, transfer_p50_ms: null, few_samples: true },
  routeOk: true,
  cexWithdrawProven: true,
});
assert(!noSamples.armable, "no transfer samples → not armable");

const learningFew = scoreAutopilotAes({
  allInNetPct: 0.8,
  allInNetUsdt: 0.8,
  amountUsdt: 100,
  minNetPct: 0,
  aesMinScore: 48,
  minTransferSamples: 8,
  buyExchange: "bybit",
  sellExchange: "gate",
  freeByExchange: { bybit: 120, gate: 80, bingx: 100, okx: 100 },
  stats: {
    ...emptyStats,
    transfer_n: 4,
    few_samples: true,
    episode_p50_ms: 400_000,
    transfer_p50_ms: 120_000,
  },
  routeOk: true,
  policy: "learning",
});
assert(learningFew.armable, "learning may arm with few transfer samples");

const learningZero = scoreAutopilotAes({
  allInNetPct: 1.2,
  allInNetUsdt: 1.2,
  amountUsdt: 100,
  minNetPct: 0,
  aesMinScore: 48,
  minTransferSamples: 4,
  buyExchange: "bybit",
  sellExchange: "gate",
  freeByExchange: { bybit: 100, gate: 100, bingx: 100, okx: 100 },
  stats: { ...emptyStats, transfer_n: 0, transfer_p50_ms: null, few_samples: true },
  routeOk: true,
  policy: "learning",
});
assert(!learningZero.armable, "learning still blocks n=0 without proven wd");

const learningZeroProven = scoreAutopilotAes({
  allInNetPct: 0.65,
  allInNetUsdt: 0.96,
  amountUsdt: 148,
  minNetPct: 0.35,
  aesMinScore: 48,
  minTransferSamples: 4,
  buyExchange: "okx",
  sellExchange: "bybit",
  freeByExchange: { bybit: 150, gate: 100, bingx: 147, okx: 151 },
  stats: { ...emptyStats, transfer_n: 0, transfer_p50_ms: null, few_samples: true },
  routeOk: true,
  policy: "learning",
  cexWithdrawProven: true,
  liveEpisodeAgeMs: 90_000,
});
assert(
  learningZeroProven.armable,
  `learning proven wd should arm mid edge (score=${learningZeroProven.score})`,
);

// Prod near-miss shape: hist p50 ≪ transfer, flashy, but all-in +0.57% —
// softer learning penalties + aes_min 48 must arm without live age.
const learningFlashy = scoreAutopilotAes({
  allInNetPct: 0.57,
  allInNetUsdt: 0.63,
  amountUsdt: 110,
  minNetPct: 0,
  aesMinScore: 48,
  minTransferSamples: 4,
  buyExchange: "bybit",
  sellExchange: "bingx",
  freeByExchange: { bybit: 110, gate: 100, bingx: 40, okx: 100 },
  stats: {
    ...emptyStats,
    transfer_n: 5,
    few_samples: false,
    episode_p50_ms: 12_000,
    transfer_p50_ms: 135_000,
    flash_rate: 0.8,
    completion_rate: null,
    burn_rate: null,
  },
  routeOk: true,
  policy: "learning",
});
assert(
  learningFlashy.armable && learningFlashy.score >= 48,
  `learning flashy near-miss should arm (got score=${learningFlashy.score})`,
);

// Live sticky episode overrides flashy hist p50.
const learningLiveSticky = scoreAutopilotAes({
  allInNetPct: 0.4,
  allInNetUsdt: 0.44,
  amountUsdt: 110,
  minNetPct: 0,
  aesMinScore: 48,
  minTransferSamples: 4,
  buyExchange: "bybit",
  sellExchange: "bingx",
  freeByExchange: { bybit: 110, gate: 100, bingx: 40, okx: 100 },
  stats: {
    ...emptyStats,
    transfer_n: 5,
    episode_p50_ms: 12_000,
    transfer_p50_ms: 135_000,
    flash_rate: 0.8,
    completion_rate: null,
    burn_rate: null,
  },
  liveEpisodeAgeMs: 200_000,
  routeOk: true,
  policy: "learning",
});
assert(
  learningLiveSticky.armable,
  "learning live sticky episode should arm",
);
assert(
  learningLiveSticky.reasons.some((r) => r.includes("live эпизод")),
  "should mention live survival",
);

assert(percentile([1, 2, 3, 4], 0.5) === 2.5, "p50");
assert(parseAutopilotIdleTimeoutMin(90) === 90, "idle 10-min step");
assert(parseAutopilotIdleTimeoutMin(120) === 120, "idle 120");
assert(parseAutopilotIdleTimeoutMin(85) === 90, "idle round to 10");
assert(parseAutopilotIdleTimeoutMin(999) === 60, "idle out of range → 60");

const sink = inventorySinkScore({
  buy: "okx",
  sell: "gate",
  freeByExchange: { bybit: 100, gate: 20, bingx: 100, okx: 180 },
});
assert(sink > 0, "sink toward empty gate");

console.log("autopilotAes.selftest: ok");
