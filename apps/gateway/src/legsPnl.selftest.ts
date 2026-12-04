/**
 * Run: cd apps/gateway && npx tsx src/legsPnl.selftest.ts
 * Synthetic fixtures only — fee normalization and leg PnL math.
 */
import assert from "node:assert/strict";
import type { SpotOrder } from "./spot/types.js";
import {
  applyLegsOutcome,
  dualLegPnl,
  emptyLegsDay,
  legFeeUsdt,
  LEG_FEE_EST_RATE,
  normalizeLegsDay,
  oneLegPnl,
  totalLegsPnl,
  type LegsOutcome,
} from "./legsPnl.js";

function mk(p: Partial<SpotOrder> & Pick<SpotOrder, "side">): SpotOrder {
  return {
    orderId: "1",
    clientOrderId: "c",
    symbol: "NEAR-USDT",
    status: "Filled",
    filledQty: 0,
    avgPrice: 0,
    cumExecValue: 0,
    feeUsdt: 0,
    rawStatus: "filled",
    ...p,
  };
}

const close = (a: number | null, b: number, eps = 1e-3, msg = ""): void => {
  assert.ok(a != null, `expected number, got null ${msg}`);
  assert.ok(Math.abs(a - b) < eps, `${msg}: got ${a}, want ${b}`);
};

// ── R2 fee normalization ────────────────────────────────────────────────
{
  // quote fee → as is
  const q = legFeeUsdt(
    mk({ side: "Sell", cumExecValue: 20, feeRaw: 0.02, feeAsset: "USDT" }),
    "NEAR",
  );
  close(q.usdt, 0.02, 1e-9, "quote fee");
  assert.equal(q.estimated, false);

  // base fee → fee × price
  const b = legFeeUsdt(
    mk({
      side: "Buy",
      filledQty: 10,
      avgPrice: 2,
      cumExecValue: 20,
      feeRaw: 0.01,
      feeAsset: "NEAR",
    }),
    "NEAR",
  );
  close(b.usdt, 0.01 * 2, 1e-9, "base fee");
  assert.equal(b.estimated, false);

  // unknown currency → estimate, flagged
  const u = legFeeUsdt(
    mk({ side: "Buy", cumExecValue: 20, feeRaw: 0.02, feeAsset: null }),
    "NEAR",
  );
  close(u.usdt, LEG_FEE_EST_RATE * 20, 1e-9, "unknown fee est");
  assert.equal(u.estimated, true);

  // other coin (e.g. BNB discount) → estimate
  const o = legFeeUsdt(
    mk({ side: "Buy", cumExecValue: 100, feeRaw: 0.01, feeAsset: "BNB" }),
    "NEAR",
  );
  assert.equal(o.estimated, true);
  close(o.usdt, 0.1, 1e-9, "other coin est");
}

// ── Dual PnL ───────────────────────────────────────────────────────────
{
  const buy = mk({
    side: "Buy",
    filledQty: 10,
    avgPrice: 3.1,
    cumExecValue: 31,
    feeRaw: 0.01,
    feeAsset: "NEAR",
  });
  const sell = mk({
    side: "Sell",
    filledQty: 10,
    avgPrice: 3.2,
    cumExecValue: 32,
    feeRaw: 0.032,
    feeAsset: "USDT",
  });
  const r = dualLegPnl(buy, sell, "NEAR");
  // 32 − 31 − 0.01·3.1 − 0.032 = 0.937
  close(r.pnl, 0.937, 1e-6, "dual pnl");
  assert.equal(r.estimated, false);
}

// ── R1 one_leg PnL ─────────────────────────────────────────────────────
{
  // sell filled, buy missed, hedge bought back (synthetic)
  const sell = mk({
    side: "Sell",
    filledQty: 10,
    avgPrice: 2,
    cumExecValue: 20,
    feeRaw: 0.02,
    feeAsset: "USDT",
  });
  const hedge = mk({
    side: "Buy",
    filledQty: 10,
    avgPrice: 2.05,
    cumExecValue: 20.5,
    feeRaw: 0.01,
    feeAsset: "NEAR",
  });
  const r = oneLegPnl("sell", sell, hedge, "NEAR");
  // 20 − 20.5 − 0.02 − 0.01·2.05 = −0.5405
  close(r.pnl, -0.5405, 1e-6, "one_leg sell filled");
  assert.equal(r.estimated, false);

  // buy filled, hedge sold 99.8%: residual 0.2% not realized
  const buy = mk({
    side: "Buy",
    filledQty: 100,
    avgPrice: 1,
    cumExecValue: 100,
    feeRaw: 0.1,
    feeAsset: "USDT",
  });
  const hSell = mk({
    side: "Sell",
    filledQty: 99.8,
    avgPrice: 1.01,
    cumExecValue: 100.798,
    feeRaw: 0.1008,
    feeAsset: "USDT",
  });
  const r2 = oneLegPnl("buy", buy, hSell, "NEAR");
  // 100.798 − 100·0.998 − 0.1·0.998 − 0.1008 = 0.7974
  close(r2.pnl, 0.7974, 1e-3, "one_leg buy filled, 99.8% hedged");

  // no hedge → null (open exposure)
  assert.equal(oneLegPnl("buy", buy, null, "NEAR").pnl, null);
}

// ── Day accounting (R1/R4) ─────────────────────────────────────────────
{
  const day = emptyLegsDay("2024-01-02");
  const dual: LegsOutcome = {
    kind: "dual_fill",
    buy: mk({ side: "Buy", filledQty: 10, avgPrice: 3.1, cumExecValue: 31, feeRaw: 0.01, feeAsset: "NEAR" }),
    sell: mk({ side: "Sell", filledQty: 10, avgPrice: 3.2, cumExecValue: 32, feeRaw: 0.032, feeAsset: "USDT" }),
    pnl_usdt: 0.937,
    fee_est: false,
    limit_buy: null,
    limit_sell: null,
    elapsed_ms: 800,
  };
  const oneSell: LegsOutcome = {
    kind: "one_leg",
    filled: "sell",
    order: mk({ side: "Sell", filledQty: 10, avgPrice: 2, cumExecValue: 20 }),
    other_err: "buy_no_fill",
    hedge: mk({ side: "Buy", filledQty: 10, avgPrice: 2.05, cumExecValue: 20.5 }),
    hedge_err: null,
    pnl_usdt: -0.5405,
    fee_est: false,
    limit_buy: 3.14,
    limit_sell: 3.13,
    elapsed_ms: 737,
  };
  const oneOpen: LegsOutcome = {
    kind: "one_leg",
    filled: "buy",
    order: mk({ side: "Buy", filledQty: 10, avgPrice: 1, cumExecValue: 10 }),
    other_err: "sell_no_fill",
    hedge: null,
    hedge_err: "hedge timeout",
    pnl_usdt: null,
    fee_est: true,
    limit_buy: null,
    limit_sell: null,
    elapsed_ms: 900,
  };
  const none: LegsOutcome = {
    kind: "none",
    buy_err: "buy_no_fill",
    sell_err: "insufficient balance",
    limit_buy: null,
    limit_sell: null,
    elapsed_ms: 500,
  };
  applyLegsOutcome(day, dual);
  applyLegsOutcome(day, oneSell);
  applyLegsOutcome(day, oneOpen);
  applyLegsOutcome(day, none);

  assert.equal(day.dual_fill, 1);
  assert.equal(day.one_leg, 2);
  assert.equal(day.none, 1);
  assert.equal(day.hedge_ok, 1, "oneSell hedged");
  assert.equal(day.hedge_fail, 1, "oneOpen hedge_err");
  close(day.pnl_usdt, 0.937, 1e-6, "dual pnl day");
  close(day.one_leg_pnl_usdt, -0.5405, 1e-6, "one_leg pnl day (open not included)");
  assert.equal(day.one_leg_open_n, 1);
  assert.equal(day.fee_est_n, 1);
  // sell filled → buy leg failed (×2 one_legs with filled=sell? only oneSell is sell; oneOpen buy filled → sell failed)
  assert.equal(day.fail_buy, 2, "buy-leg fails: none.buy_err + oneSell");
  assert.equal(day.fail_sell, 2, "sell-leg fails: oneOpen + none.sell_err");
  assert.ok(day.err_top["buy_no_fill"] >= 2);
  close(totalLegsPnl(day), 0.937 - 0.5405, 1e-6, "total pnl (guard basis)");
}

// ── Legacy Redis JSON migration ────────────────────────────────────────
{
  const legacy = normalizeLegsDay(
    { ymd: "2024-01-01", dual_fill: 2, one_leg: 1, none: 0, hedge_ok: 1, hedge_fail: 0, pnl_usdt: 1.5, updated_at: 1 },
    "2024-01-01",
  );
  assert.equal(legacy.one_leg_pnl_usdt, 0);
  assert.equal(legacy.one_leg_open_n, 0);
  assert.equal(legacy.fee_est_n, 0);
  assert.equal(legacy.fail_buy, 0);
  assert.deepEqual(legacy.err_top, {});
  assert.equal(legacy.pnl_usdt, 1.5);
  assert.equal(normalizeLegsDay(null, "x").dual_fill, 0);
}

// ── err_top cap ────────────────────────────────────────────────────────
{
  const day = emptyLegsDay("2024-01-02");
  for (let i = 0; i < 20; i++) {
    applyLegsOutcome(day, {
      kind: "none",
      buy_err: `err-${i}`,
      sell_err: null,
      limit_buy: null,
      limit_sell: null,
      elapsed_ms: 1,
    });
  }
  assert.ok(Object.keys(day.err_top).length <= 12, "err_top capped");
  assert.equal(day.none, 20);
}

console.log("legsPnl.selftest OK");
