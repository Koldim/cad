import assert from "node:assert/strict";
import {
  clearInstrumentCache,
  cachedInstrument,
} from "./instrumentCache.js";
import {
  fillPollDelayMs,
  isFillPollDone,
  isTerminalStatus,
} from "./fillPoll.js";
import type { SpotOrder } from "./types.js";

assert.equal(fillPollDelayMs(0), 50);
assert.equal(fillPollDelayMs(1), 100);
assert.equal(fillPollDelayMs(2), 200);
assert.equal(fillPollDelayMs(9), 200);
assert.equal(isTerminalStatus("Filled"), true);
assert.equal(isTerminalStatus("New"), false);

const filled: SpotOrder = {
  orderId: "1",
  clientOrderId: "c",
  symbol: "X",
  side: "Buy",
  status: "Filled",
  filledQty: 1,
  avgPrice: 1,
  cumExecValue: 1,
  feeUsdt: 0,
  rawStatus: "filled",
};
assert.equal(isFillPollDone(filled), true);

clearInstrumentCache();
let fetches = 0;
const a = await cachedInstrument("test", "NEAR/USDT", async () => {
  fetches += 1;
  return {
    symbol: "NEAR_USDT",
    baseCoin: "NEAR",
    quoteCoin: "USDT",
    minOrderQty: 0.1,
    minOrderAmt: 1,
    qtyStep: 0.1,
    tickSize: 0.001,
  };
});
const b = await cachedInstrument("test", "NEAR/USDT", async () => {
  fetches += 1;
  return a;
});
assert.equal(fetches, 1);
assert.equal(b.symbol, a.symbol);

console.log("fillPoll.selftest ok");
