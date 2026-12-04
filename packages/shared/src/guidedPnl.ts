/**
 * Canonical guided-round PnL (paper estimate vs live fact).
 */

import type { ExecutedTrade, GuidedTradeLegs } from "./index.js";

export type GuidedPnlBasis =
  | "preview_freeze"
  | "partial"
  | "mtm"
  | "legs"
  | "equity"
  | "mixed";

export interface GuidedPnlSnapshot {
  basis: GuidedPnlBasis;
  expected_usdt: number | null;
  expected_pct: number | null;
  running_usdt: number | null;
  running_pct: number | null;
  arb_usdt: number | null;
  rebalance_fee_usdt: number;
  withdraw_fee_usdt: number;
  spot_fees_usdt: number;
  equalize_fee_usdt: number;
  net_usdt: number | null;
  equity_delta_usdt: number | null;
  delta_vs_expected_usdt: number | null;
  note: string | null;
}

export interface GuidedPnlContext {
  /** Sell-venue mid for in-flight MTM (optional). */
  markSellMid?: number | null;
  /** Force paper-style freeze even if mode missing. */
  forcePaper?: boolean;
}

/** Equity vs legs divergence threshold (TZ D4). */
export function equityLegsThresholdUsdt(notionalUsdt: number): number {
  const n = Number.isFinite(notionalUsdt) ? Math.max(0, notionalUsdt) : 0;
  return Math.max(0.5, n * 0.0015);
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function feeInventory(legs: GuidedTradeLegs | null | undefined): {
  rebalance_fee_usdt: number;
  equalize_fee_usdt: number;
} {
  const rebalance_fee_usdt = (legs?.rebalance ?? []).reduce(
    (s, l) => s + num(l.fee_usdt),
    0,
  );
  const equalize_fee_usdt = (legs?.equalize?.legs ?? []).reduce(
    (s, l) => s + num(l.fee_usdt),
    0,
  );
  return { rebalance_fee_usdt, equalize_fee_usdt };
}

function withdrawFeeUsdt(trade: ExecutedTrade): number {
  return num(trade.legs?.asset_withdraw?.fee_usdt);
}

function spotFeesUsdt(trade: ExecutedTrade): number {
  return (
    num(trade.buy_fee_usdt) +
    num(trade.legs?.sell?.fee_usdt) +
    num(trade.legs?.unwind?.fee_usdt)
  );
}

function buyCostUsdt(trade: ExecutedTrade): number | null {
  const qty = trade.buy_fill_qty;
  const px = trade.buy_fill_price;
  if (qty == null || px == null || !(qty > 0) || !(px > 0)) return null;
  return qty * px;
}

function sellProceedsUsdt(trade: ExecutedTrade): number | null {
  const leg = trade.legs?.sell ?? trade.legs?.unwind;
  if (leg?.qty != null && leg?.price != null && leg.qty > 0 && leg.price > 0) {
    return leg.qty * leg.price;
  }
  return null;
}

function pctOfNotional(
  usdt: number | null,
  notional: number,
): number | null {
  if (usdt == null || !(notional > 0)) return null;
  return (usdt / notional) * 100;
}

function baseExpected(trade: ExecutedTrade): {
  expected_usdt: number | null;
  expected_pct: number | null;
} {
  return {
    expected_usdt: trade.expected_net_usdt,
    expected_pct: trade.expected_net_pct,
  };
}

function withDelta(
  snap: Omit<GuidedPnlSnapshot, "delta_vs_expected_usdt">,
): GuidedPnlSnapshot {
  const delta =
    snap.net_usdt != null && snap.expected_usdt != null
      ? snap.net_usdt - snap.expected_usdt
      : snap.running_usdt != null &&
          snap.expected_usdt != null &&
          snap.basis !== "preview_freeze"
        ? snap.running_usdt - snap.expected_usdt
        : snap.basis === "preview_freeze" &&
            snap.expected_usdt != null &&
            snap.running_usdt != null
          ? 0
          : null;
  return { ...snap, delta_vs_expected_usdt: delta };
}

/** Merge snapshot into existing legs (preserves non-pnl fields). */
export function attachGuidedPnl(
  trade: ExecutedTrade,
  snap: GuidedPnlSnapshot,
): GuidedTradeLegs {
  return {
    ...(trade.legs ?? {}),
    pnl: {
      basis: snap.basis,
      expected_usdt: snap.expected_usdt,
      expected_pct: snap.expected_pct,
      running_usdt: snap.running_usdt,
      running_pct: snap.running_pct,
      arb_usdt: snap.arb_usdt,
      rebalance_fee_usdt: snap.rebalance_fee_usdt,
      withdraw_fee_usdt: snap.withdraw_fee_usdt,
      spot_fees_usdt: snap.spot_fees_usdt,
      equalize_fee_usdt: snap.equalize_fee_usdt,
      net_usdt: snap.net_usdt,
      equity_delta_usdt: snap.equity_delta_usdt,
      delta_vs_expected_usdt: snap.delta_vs_expected_usdt,
      note: snap.note,
    },
  };
}

/**
 * Compute PnL snapshot for a guided trade.
 * Does not mutate trade; caller attaches via attachGuidedPnl / DB patch.
 */
export function computeGuidedPnl(
  trade: ExecutedTrade,
  ctx: GuidedPnlContext = {},
): GuidedPnlSnapshot {
  const { expected_usdt, expected_pct } = baseExpected(trade);
  const { rebalance_fee_usdt, equalize_fee_usdt } = feeInventory(trade.legs);
  const withdraw_fee_usdt = withdrawFeeUsdt(trade);
  const spot_fees_usdt = spotFeesUsdt(trade);
  const notional = num(trade.notional_usdt);
  const isPaper =
    ctx.forcePaper === true ||
    trade.mode === "paper";

  const equity_delta_usdt =
    trade.balance_after_usdt != null && trade.balance_before_usdt != null
      ? trade.balance_after_usdt - trade.balance_before_usdt
      : null;

  if (isPaper) {
    // Stage 4: no fake realized — estimate only in expected/running.
    return withDelta({
      basis: "preview_freeze",
      expected_usdt,
      expected_pct,
      running_usdt: expected_usdt,
      running_pct: expected_pct,
      arb_usdt:
        expected_usdt != null
          ? expected_usdt + rebalance_fee_usdt + equalize_fee_usdt
          : null,
      rebalance_fee_usdt,
      withdraw_fee_usdt,
      spot_fees_usdt,
      equalize_fee_usdt,
      net_usdt: null,
      equity_delta_usdt: null,
      note: "учебная оценка на старте · не на бирже",
    });
  }

  const buyCost = buyCostUsdt(trade);
  const sellProceeds = sellProceedsUsdt(trade);
  const knownFees =
    spot_fees_usdt + withdraw_fee_usdt + rebalance_fee_usdt + equalize_fee_usdt;

  // Terminal with sell (or unwind treated as sell leg)
  const terminal =
    trade.status !== "in_progress" ||
    trade.guided_state === "completed" ||
    trade.guided_state === "reconciling";

  if (sellProceeds != null && buyCost != null) {
    const arb_usdt = sellProceeds - buyCost;
    const net_legs = sellProceeds - buyCost - knownFees;
    let basis: GuidedPnlBasis = "legs";
    let note: string | null = null;
    let net_usdt: number | null = net_legs;

    if (equity_delta_usdt != null && Number.isFinite(equity_delta_usdt)) {
      const thr = equityLegsThresholdUsdt(notional);
      if (Math.abs(equity_delta_usdt - net_legs) > thr) {
        basis = "mixed";
        note = `legs ${net_legs.toFixed(4)} ≠ equity ${equity_delta_usdt.toFixed(4)} (порог ${thr.toFixed(2)})`;
      }
    }

    // No usable fills but equity exists → equity fallback (caller may pass status completed)
    if (
      !(sellProceeds > 0) &&
      equity_delta_usdt != null &&
      terminal
    ) {
      basis = "equity";
      net_usdt = equity_delta_usdt;
      note = note ?? "fallback: equity delta";
    }

    return withDelta({
      basis,
      expected_usdt,
      expected_pct,
      running_usdt: net_usdt,
      running_pct: pctOfNotional(net_usdt, notional),
      arb_usdt,
      rebalance_fee_usdt,
      withdraw_fee_usdt,
      spot_fees_usdt,
      equalize_fee_usdt,
      net_usdt: trade.status === "in_progress" && trade.guided_state !== "reconciling"
        ? null
        : net_usdt,
      equity_delta_usdt,
      note,
    });
  }

  // Partial / MTM after buy
  if (buyCost != null && (trade.buy_fill_qty ?? 0) > 0) {
    const mark = ctx.markSellMid;
    const qty = trade.buy_fill_qty!;
    if (mark != null && mark > 0) {
      const running =
        mark * qty - buyCost - num(trade.buy_fee_usdt) - withdraw_fee_usdt - rebalance_fee_usdt;
      return withDelta({
        basis: "mtm",
        expected_usdt,
        expected_pct,
        running_usdt: running,
        running_pct: pctOfNotional(running, notional),
        arb_usdt: mark * qty - buyCost,
        rebalance_fee_usdt,
        withdraw_fee_usdt,
        spot_fees_usdt: num(trade.buy_fee_usdt),
        equalize_fee_usdt,
        net_usdt: null,
        equity_delta_usdt,
        note: "оценка по mid sell · до продажи",
      });
    }

    const running = -(num(trade.buy_fee_usdt) + withdraw_fee_usdt + rebalance_fee_usdt);
    return withDelta({
      basis: "partial",
      expected_usdt,
      expected_pct,
      running_usdt: running,
      running_pct: pctOfNotional(running, notional),
      arb_usdt: null,
      rebalance_fee_usdt,
      withdraw_fee_usdt,
      spot_fees_usdt: num(trade.buy_fee_usdt),
      equalize_fee_usdt,
      net_usdt: null,
      equity_delta_usdt,
      note: "после buy · sell ещё не было",
    });
  }

  // Pre-buy or aborted early
  if (
    trade.status !== "in_progress" &&
    equity_delta_usdt != null &&
    Number.isFinite(equity_delta_usdt)
  ) {
    return withDelta({
      basis: "equity",
      expected_usdt,
      expected_pct,
      running_usdt: equity_delta_usdt,
      running_pct: pctOfNotional(equity_delta_usdt, notional),
      arb_usdt: null,
      rebalance_fee_usdt,
      withdraw_fee_usdt,
      spot_fees_usdt,
      equalize_fee_usdt,
      net_usdt: equity_delta_usdt,
      equity_delta_usdt,
      note: "без sell fill · equity",
    });
  }

  return withDelta({
    basis: "partial",
    expected_usdt,
    expected_pct,
    running_usdt: expected_usdt,
    running_pct: expected_pct,
    arb_usdt: null,
    rebalance_fee_usdt,
    withdraw_fee_usdt,
    spot_fees_usdt,
    equalize_fee_usdt,
    net_usdt: null,
    equity_delta_usdt,
    note: trade.mode === "live" ? "ожидание исполнения" : null,
  });
}

/** Human-readable RU badge for basis. */
export const GUIDED_PNL_BASIS_RU: Record<GuidedPnlBasis, string> = {
  preview_freeze: "оценка на старте",
  partial: "частичный факт",
  mtm: "MTM в пути",
  legs: "факт (ноги)",
  equity: "факт (equity)",
  mixed: "факт (ноги · сверка equity)",
};
