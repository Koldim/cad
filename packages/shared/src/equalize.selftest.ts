/** Run: pnpm --filter @cad/shared exec tsx src/equalize.selftest.ts */
import {
  EQUALIZE_EXCHANGES,
  buildEqualizePlan,
  inventorySkewPct,
  splitEqualCents,
} from "./equalize.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

{
  const n = EQUALIZE_EXCHANGES.length;
  const c = splitEqualCents(100);
  assert(
    EQUALIZE_EXCHANGES.reduce((s, e) => s + c[e]!, 0) === 100,
    "cents sum",
  );
  const base = Math.floor(100 / n);
  const rem = 100 % n;
  for (let i = 0; i < n; i++) {
    const want = base + (i < rem ? 1 : 0);
    assert(c[EQUALIZE_EXCHANGES[i]!] === want, `split idx ${i}`);
  }
}

{
  const c = splitEqualCents(10);
  assert(
    EQUALIZE_EXCHANGES.reduce((s, e) => s + c[e]!, 0) === 10,
    "10 cents",
  );
}

{
  const free = Object.fromEntries(
    EQUALIZE_EXCHANGES.map((e, i) => [e, i === 0 ? 100 : 0]),
  ) as Record<(typeof EQUALIZE_EXCHANGES)[number], number>;
  const p = buildEqualizePlan({
    free,
    minDeltaUsdt: 10,
    minLegUsdt: 5,
    feeByExchange: { bybit: 0.2 },
    shadow: true,
  });
  assert(!p.skipped_reason, `unexpected skip ${p.skipped_reason}`);
  assert(p.legs.length >= 1, "legs");
  assert(
    p.legs.every((l) => l.status === "shadow"),
    "shadow status",
  );
  const target = 100 / EQUALIZE_EXCHANGES.length;
  assert(Math.abs(p.targets.bybit - target) < 0.02, `target ~${target}`);
}

{
  const free = Object.fromEntries(
    EQUALIZE_EXCHANGES.map((e, i) => [e, i === 0 ? 100 : 0]),
  ) as Record<(typeof EQUALIZE_EXCHANGES)[number], number>;
  const p = buildEqualizePlan({
    free,
    feeByExchange: { bybit: 1 },
    maxFeePctOfLeg: 1,
  });
  assert(p.skipped_reason === "fee_pct_high", "fee pct gate");
}

{
  const each = 100 / EQUALIZE_EXCHANGES.length;
  const free = Object.fromEntries(
    EQUALIZE_EXCHANGES.map((e) => [e, each]),
  ) as Record<(typeof EQUALIZE_EXCHANGES)[number], number>;
  const p = buildEqualizePlan({ free, minDeltaUsdt: 10 });
  assert(p.skipped_reason === "below_threshold", "balanced skip");
}

{
  const free = Object.fromEntries(
    EQUALIZE_EXCHANGES.map((e, i) => [e, i === 0 ? 80 : 10]),
  ) as Record<(typeof EQUALIZE_EXCHANGES)[number], number>;
  const p = buildEqualizePlan({
    free,
    feeByExchange: { bybit: 5 },
    maxFeeUsdt: 3,
  });
  assert(p.skipped_reason === "fee_high", "fee gate");
}

{
  const free = Object.fromEntries(
    EQUALIZE_EXCHANGES.map((e, i) => [e, i === 0 ? 80 : 10]),
  ) as Record<(typeof EQUALIZE_EXCHANGES)[number], number>;
  const skew = inventorySkewPct(free);
  assert(skew != null && skew > 30, `skew ${skew}`);
}

{
  const free = Object.fromEntries(
    EQUALIZE_EXCHANGES.map((e) => [e, 4]),
  ) as Record<(typeof EQUALIZE_EXCHANGES)[number], number>;
  const p = buildEqualizePlan({ free, minLegUsdt: 5 });
  assert(p.skipped_reason === "below_min_total", "min total scales with N");
}

console.log("equalize.selftest ok");
