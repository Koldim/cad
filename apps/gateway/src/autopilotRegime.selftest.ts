/**
 * Tiny regime classifier sanity (node --import tsx or via vitest/tsx).
 * Run: pnpm --filter @cad/gateway exec tsx src/autopilotRegime.selftest.ts
 */
import {
  applyRegime,
  classifyRegime,
  freshRegimeState,
  stepRegime,
} from "./autopilotRegime.js";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

const statsWarm = {
  low: { n: 1, surv: 0.5 },
  mid: { n: 1, surv: 0.5 },
  high: { n: 0, surv: null },
};
assert(classifyRegime(statsWarm, null) === "warmup", "warmup");

const statsQuiet = {
  low: { n: 8, surv: 0.55 },
  mid: { n: 6, surv: 0.4 },
  high: { n: 2, surv: 0.2 },
};
assert(classifyRegime(statsQuiet, null) === "quiet", "quiet");

const statsToxic = {
  low: { n: 4, surv: 0.3 },
  mid: { n: 8, surv: 0.15 },
  high: { n: 2, surv: 0.1 },
};
assert(classifyRegime(statsToxic, 0.4) === "toxic", "toxic vs ema");

const st = freshRegimeState();
for (let i = 0; i < 10; i++) {
  st.probes.push({ ts: Date.now(), band: "low", survived: true });
  st.probes.push({ ts: Date.now(), band: "mid", survived: true });
}
stepRegime(st, Date.now(), 60);
assert(st.regime === "quiet" || st.regime === "normal", `step→${st.regime}`);

const toxic = freshRegimeState();
applyRegime(toxic, "toxic", Date.now());
assert(toxic.min_net >= 1.15, `toxic net ${toxic.min_net}`);
assert(toxic.sticky_s >= 60, `toxic sticky ${toxic.sticky_s}`);

console.log("autopilotRegime.selftest ok");
