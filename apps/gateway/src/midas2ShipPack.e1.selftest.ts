import assert from "node:assert/strict";
import {
  shipLiveEffectiveFloor,
  shipSizeCapUsdt,
} from "./midas2ShipPack.js";

assert.equal(
  shipLiveEffectiveFloor({ bookFloor: 0.28 }),
  0.4,
  "quiet floor+buf capped by liveMin 0.40",
);
assert.ok(
  Math.abs(shipLiveEffectiveFloor({ bookFloor: 0.38 }) - 0.48) < 1e-9,
  "default floor 0.38 + 0.10",
);
assert.equal(
  shipLiveEffectiveFloor({
    bookFloor: 0.28,
    liveBufferPct: 0.05,
    liveMinNr: 0.35,
  }),
  0.35,
);

const red = shipSizeCapUsdt({
  profile: "SHIP_EXEC",
  smokeMaxUsdt: 80,
  sizeMaxUsdt: 250,
  dayPnlUsdt: -3.9,
  dayTakes: 13,
});
assert.equal(red.unlocked, false);
assert.equal(red.cap_usdt, 80);

const green = shipSizeCapUsdt({
  profile: "SHIP_EXEC",
  smokeMaxUsdt: 80,
  sizeMaxUsdt: 250,
  dayPnlUsdt: 1.2,
  dayTakes: 10,
});
assert.equal(green.unlocked, true);
assert.equal(green.cap_usdt, 250);

console.log("midas2ShipPack.e1.selftest ok");
