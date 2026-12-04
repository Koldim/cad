/** Run: pnpm --filter @cad/shared exec tsx src/suggestRoundAmount.selftest.ts */
import {
  formatSuggestedAmount,
  suggestRoundAmountUsdt,
  type BookLevel,
} from "./index.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function levels(n: number, price: number, qtyEach: number): BookLevel[] {
  return Array.from({ length: n }, () => ({ price, qty: qtyEach }));
}

// Deep books (~$500 each side at px=1): balance 80, rails 100 → suggest ≤80
{
  const r = suggestRoundAmountUsdt({
    buyAsks: levels(10, 1, 50),
    sellBids: levels(10, 1.01, 50),
    buyFee: 0.001,
    sellFee: 0.001,
    withdrawFeeUsdt: 0.1,
    minNetPct: -1,
    balanceCapUsdt: 80,
    railCapUsdt: 100,
  });
  assert(r.amount_usdt === 80, `balance cap got ${r.amount_usdt}`);
  assert(r.capped_by === "balance", `capped_by ${r.capped_by}`);
}

// Thin book: only ~40 USDT depth → suggest ≤ depth
{
  const r = suggestRoundAmountUsdt({
    buyAsks: levels(2, 1, 20),
    sellBids: levels(2, 1.02, 20),
    buyFee: 0.001,
    sellFee: 0.001,
    withdrawFeeUsdt: 0,
    minNetPct: -5,
    balanceCapUsdt: 500,
    railCapUsdt: 500,
  });
  assert(r.amount_usdt > 0 && r.amount_usdt <= 40, `depth got ${r.amount_usdt}`);
  assert(r.capped_by === "depth" || r.amount_usdt <= r.book_fillable_usdt, "depth cap");
}

// Rails win
{
  const r = suggestRoundAmountUsdt({
    buyAsks: levels(20, 1, 50),
    sellBids: levels(20, 1.01, 50),
    buyFee: 0.001,
    sellFee: 0.001,
    withdrawFeeUsdt: 0.05,
    minNetPct: -1,
    balanceCapUsdt: 500,
    railCapUsdt: 50,
  });
  assert(r.amount_usdt === 50, `rails got ${r.amount_usdt}`);
  assert(r.capped_by === "rails", `capped_by ${r.capped_by}`);
}

assert(formatSuggestedAmount(87.6) === "87", "format int");
assert(formatSuggestedAmount(5.26) === "5.3", "format decimal");

console.log("suggestRoundAmount.selftest: ok");
