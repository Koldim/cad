/** Run: node --import tsx src/guidedPnl.selftest.ts (from packages/shared) */
import {
  attachGuidedPnl,
  computeGuidedPnl,
  equityLegsThresholdUsdt,
} from "./guidedPnl.js";
import type { ExecutedTrade } from "./index.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function base(partial: Partial<ExecutedTrade>): ExecutedTrade {
  return {
    id: "t1",
    user_id: "u1",
    spread_id: "gate>bybit:STX/USDT",
    symbol: "STX/USDT",
    buy_exchange: "gate",
    sell_exchange: "bybit",
    notional_usdt: 100,
    net_pct_at_take: 0.2,
    status: "in_progress",
    checklist: {},
    balance_before_usdt: 1000,
    balance_after_usdt: null,
    realized_pnl_usdt: null,
    balance_warning: null,
    started_at: Date.now(),
    ended_at: null,
    notes: null,
    kind: "guided",
    guided_state: "buying",
    mode: "live",
    network: "STX",
    network_label: "STX",
    expected_net_usdt: 0.2,
    expected_net_pct: 0.2,
    rebalance_plan: null,
    step_index: 1,
    step_label: "buy",
    legs: null,
    client_buy_order_id: null,
    buy_order_id: null,
    buy_fill_qty: null,
    buy_fill_price: null,
    buy_fee_usdt: null,
    mid_at_confirm: null,
    failure_reason: null,
    unwind_confirm_required: false,
    withdraw_address: null,
    withdraw_network: null,
    asset_withdraw_id: null,
    ...partial,
  };
}

{
  assert(equityLegsThresholdUsdt(100) === 0.5, "thr floor");
  assert(equityLegsThresholdUsdt(100_000) === 150, "thr pct");
}

{
  const paper = computeGuidedPnl(
    base({ mode: "paper", status: "completed", guided_state: "completed" }),
  );
  assert(paper.basis === "preview_freeze", "paper basis");
  assert(paper.net_usdt === null, "paper no realized");
  assert(paper.running_usdt === 0.2, "paper running=expected");
  assert(paper.note?.includes("учебн"), "paper note");
}

{
  const afterBuy = computeGuidedPnl(
    base({
      guided_state: "awaiting_withdraw_confirm",
      buy_fill_qty: 10,
      buy_fill_price: 10,
      buy_fee_usdt: 0.05,
      legs: {
        asset_withdraw: {
          exchange: "gate",
          asset: "STX",
          amount: 10,
          network: "STX",
          address: "x",
          fee_usdt: 0.1,
        },
      },
    }),
  );
  assert(afterBuy.basis === "partial", "partial after buy");
  assert(afterBuy.net_usdt === null, "no final yet");
  assert(
    Math.abs((afterBuy.running_usdt ?? 0) - -0.15) < 1e-9,
    `fees only running got ${afterBuy.running_usdt}`,
  );
}

{
  const mtm = computeGuidedPnl(
    base({
      guided_state: "awaiting_deposit",
      buy_fill_qty: 10,
      buy_fill_price: 10,
      buy_fee_usdt: 0.05,
    }),
    { markSellMid: 10.05 },
  );
  assert(mtm.basis === "mtm", "mtm");
  // 10.05*10 - 100 - 0.05 = 0.45
  assert(Math.abs((mtm.running_usdt ?? 0) - 0.45) < 1e-9, "mtm value");
}

{
  const done = computeGuidedPnl(
    base({
      status: "completed",
      guided_state: "completed",
      buy_fill_qty: 10,
      buy_fill_price: 10,
      buy_fee_usdt: 0.05,
      balance_after_usdt: 1000.3,
      legs: {
        sell: {
          qty: 10,
          price: 10.08,
          fee_usdt: 0.04,
          exchange: "bybit",
        },
        asset_withdraw: {
          exchange: "gate",
          asset: "STX",
          amount: 10,
          network: "STX",
          address: "x",
          fee_usdt: 0.1,
        },
      },
    }),
  );
  // S=100.8 B=100 fees=0.05+0.04+0.1=0.19 → net=0.61
  assert(done.basis === "legs" || done.basis === "mixed", "legs/mixed");
  assert(Math.abs((done.net_usdt ?? 0) - 0.61) < 1e-9, `net ${done.net_usdt}`);
  assert(
    Math.abs((done.delta_vs_expected_usdt ?? 0) - 0.41) < 1e-9,
    "delta vs expected",
  );
  const legs = attachGuidedPnl(
    base({ status: "completed", guided_state: "completed" }),
    done,
  );
  assert(legs.pnl?.basis === done.basis, "attach");
}

console.log("guidedPnl.selftest: ok");
