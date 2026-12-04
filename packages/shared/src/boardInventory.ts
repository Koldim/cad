/**
 * Board-level inventory adjustment: subtract USDT top-up (rebalance) fee
 * from displayed net when buy venue free < notional.
 */
import {
  pickTransferRoute,
  type WalletAssetStatus,
  type WalletExchangeId,
} from "./wallet.js";

export type InventoryCoverage =
  | "ok"
  | "needs_rebalance"
  | "insufficient"
  | "fee_unknown";

export interface BoardInventoryEstimate {
  coverage: InventoryCoverage;
  need_usdt: number;
  /** Absolute USDT fee for top-up withdraw(s); 0 when coverage=ok. */
  rebalance_fee_usdt: number | null;
}

type ExId = WalletExchangeId;

/** CORE4 only — satellites cold / not funding sources. */
const EXCHANGES: readonly ExId[] = ["bybit", "gate", "bingx", "okx"];
function usdtRouteFee(params: {
  from: ExId;
  to: ExId;
  amountUsdt: number;
  wallets: Partial<Record<ExId, WalletAssetStatus | null | undefined>>;
  now: number;
}): { ok: boolean; feeUsdt: number | null; unknown: boolean } {
  const route = pickTransferRoute({
    asset: "USDT",
    buyExchange: params.from,
    sellExchange: params.to,
    buyWallet: params.wallets[params.from],
    sellWallet: params.wallets[params.to],
    priceUsdt: 1,
    notionalUsdt: params.amountUsdt,
    maxFeeUsdt: null,
    now: params.now,
  });
  if (!route.ok) {
    return {
      ok: false,
      feeUsdt: null,
      unknown: route.reason === "unknown" || route.reason === "stale",
    };
  }
  if (route.fee_usdt == null || !Number.isFinite(route.fee_usdt)) {
    return { ok: true, feeUsdt: null, unknown: true };
  }
  return { ok: true, feeUsdt: route.fee_usdt, unknown: false };
}

/**
 * Estimate cheapest USDT top-up cost so buy venue can fund `notionalUsdt`.
 * Prefers a single donor that can cover the full need; else equal-split legs.
 */
export function estimateBoardRebalanceFee(params: {
  buyExchange: ExId;
  notionalUsdt: number;
  freeByExchange: Partial<Record<ExId, number>>;
  usdtWallets: Partial<Record<ExId, WalletAssetStatus | null | undefined>>;
  now?: number;
}): BoardInventoryEstimate {
  const buy = params.buyExchange;
  const notional = params.notionalUsdt;
  const now = params.now ?? Date.now();
  const buyFree = Math.max(0, Number(params.freeByExchange[buy]) || 0);
  const need = Math.max(0, notional - buyFree);

  if (!(notional > 0) || need <= 1e-6) {
    return { coverage: "ok", need_usdt: 0, rebalance_fee_usdt: 0 };
  }

  const donors = EXCHANGES.filter(
    (ex) => ex !== buy && (Number(params.freeByExchange[ex]) || 0) > 1e-9,
  );
  const othersTotal = donors.reduce(
    (s, ex) => s + Math.max(0, Number(params.freeByExchange[ex]) || 0),
    0,
  );
  if (need > othersTotal + 1e-6) {
    return {
      coverage: "insufficient",
      need_usdt: need,
      rebalance_fee_usdt: null,
    };
  }

  let bestSingle: number | null = null;
  let sawUnknown = false;

  for (const donor of donors) {
    const free = Math.max(0, Number(params.freeByExchange[donor]) || 0);
    if (free + 1e-9 < need) continue;
    const hit = usdtRouteFee({
      from: donor,
      to: buy,
      amountUsdt: need,
      wallets: params.usdtWallets,
      now,
    });
    if (hit.unknown) sawUnknown = true;
    if (!hit.ok) continue;
    if (hit.feeUsdt == null) {
      sawUnknown = true;
      continue;
    }
    if (bestSingle == null || hit.feeUsdt < bestSingle) {
      bestSingle = hit.feeUsdt;
    }
  }

  if (bestSingle != null) {
    return {
      coverage: "needs_rebalance",
      need_usdt: need,
      rebalance_fee_usdt: bestSingle,
    };
  }

  // Equal-split across donors with free (same idea as wizard default).
  const eligible = donors.filter(
    (ex) => (Number(params.freeByExchange[ex]) || 0) > 1e-9,
  );
  if (!eligible.length) {
    return {
      coverage: "insufficient",
      need_usdt: need,
      rebalance_fee_usdt: null,
    };
  }

  let remaining = need;
  let feeSum = 0;
  let feeKnown = true;
  const share = need / eligible.length;

  for (let i = 0; i < eligible.length; i++) {
    const ex = eligible[i]!;
    const isLast = i === eligible.length - 1;
    const free = Math.max(0, Number(params.freeByExchange[ex]) || 0);
    const want = isLast ? remaining : Math.min(share, remaining);
    const amt = Math.min(want, free);
    if (amt <= 1e-9) continue;
    const hit = usdtRouteFee({
      from: ex,
      to: buy,
      amountUsdt: amt,
      wallets: params.usdtWallets,
      now,
    });
    if (hit.unknown || !hit.ok || hit.feeUsdt == null) {
      sawUnknown = true;
      feeKnown = false;
    } else {
      feeSum += hit.feeUsdt;
    }
    remaining -= amt;
  }

  if (remaining > 1e-6) {
    return {
      coverage: "insufficient",
      need_usdt: need,
      rebalance_fee_usdt: null,
    };
  }

  if (!feeKnown) {
    return {
      coverage: sawUnknown ? "fee_unknown" : "insufficient",
      need_usdt: need,
      rebalance_fee_usdt: null,
    };
  }

  return {
    coverage: "needs_rebalance",
    need_usdt: need,
    rebalance_fee_usdt: feeSum,
  };
}

/** Subtract known rebalance fee from board net (pct of notional). */
export function applyBoardInventoryToNet(params: {
  netPct: number;
  feesPct: number;
  notionalUsdt: number;
  estimate: BoardInventoryEstimate;
}): {
  net_pct: number;
  fees_pct: number;
  rebalance_fee_usdt: number | null;
  inventory_coverage: InventoryCoverage;
} {
  const { estimate } = params;
  if (
    estimate.coverage === "needs_rebalance" &&
    estimate.rebalance_fee_usdt != null &&
    estimate.rebalance_fee_usdt >= 0 &&
    params.notionalUsdt > 0
  ) {
    const feePct = (estimate.rebalance_fee_usdt / params.notionalUsdt) * 100;
    return {
      net_pct: params.netPct - feePct,
      fees_pct: params.feesPct + feePct,
      rebalance_fee_usdt: estimate.rebalance_fee_usdt,
      inventory_coverage: estimate.coverage,
    };
  }
  return {
    net_pct: params.netPct,
    fees_pct: params.feesPct,
    rebalance_fee_usdt:
      estimate.coverage === "ok" ? 0 : estimate.rebalance_fee_usdt,
    inventory_coverage: estimate.coverage,
  };
}
