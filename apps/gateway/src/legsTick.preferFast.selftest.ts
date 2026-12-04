import assert from "node:assert/strict";

/** Mirror of legsTick helpers for a quick sanity check. */
function venueFastScore(buy: string, sell: string): number {
  const leg = (ex: string): number => {
    if (ex === "bybit" || ex === "bingx") return 2;
    if (ex === "okx") return 1;
    return 0;
  };
  let score = leg(buy) + leg(sell);
  if (buy === "gate" || sell === "gate") score -= 1;
  return score;
}

type Cand = {
  nr: number;
  buy: string;
  sell: string;
};

function rankPreferFast(cands: Cand[], bps: number): Cand[] {
  if (cands.length <= 1) return cands;
  const sorted = [...cands].sort((a, b) => b.nr - a.nr);
  const best = sorted[0]!.nr;
  const delta = Math.max(0, bps) / 100;
  const pool = sorted.filter((c) => best - c.nr <= delta);
  const rest = sorted.filter((c) => best - c.nr > delta);
  pool.sort((a, b) => {
    const ds =
      venueFastScore(b.buy, b.sell) - venueFastScore(a.buy, a.sell);
    if (ds !== 0) return ds;
    return b.nr - a.nr;
  });
  return [...pool, ...rest];
}

assert.ok(venueFastScore("bingx", "bybit") > venueFastScore("bingx", "gate"));
assert.ok(venueFastScore("bingx", "okx") > venueFastScore("bingx", "gate"));

const ranked = rankPreferFast(
  [
    { nr: 0.4, buy: "bingx", sell: "gate" },
    { nr: 0.38, buy: "bingx", sell: "bybit" },
    { nr: 0.2, buy: "okx", sell: "gate" },
  ],
  6,
);
// 0.40 vs 0.38 within 6bps → prefer bingx→bybit over bingx→gate
assert.equal(ranked[0]!.sell, "bybit");
assert.equal(ranked[1]!.sell, "gate");
assert.equal(ranked[2]!.nr, 0.2);

console.log("legsTick.preferFast.selftest ok");
