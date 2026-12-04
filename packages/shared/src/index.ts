/** Shared types & Redis/WS protocol helpers for Crypto Arbitrage Dashboard MVP. */

import type { EqualizePlan } from "./equalize.js";
import type { TransferRoute, WalletAssetStatus } from "./wallet.js";

// --- Symbol normalization ---

const QUOTES = ["USDT", "USDC", "BTC", "ETH"] as const;

/** Exchange-native or compact symbol → BASE/QUOTE. */
export function normalizeSymbol(raw: string): string {
  let s = raw.trim().toUpperCase();
  if (s.includes("/")) return s;
  s = s.replace(/[-_]/g, "");
  for (const q of QUOTES) {
    if (s.endsWith(q) && s.length > q.length) {
      return `${s.slice(0, -q.length)}/${q}`;
    }
  }
  return s;
}

export function toBybitSymbol(normalized: string): string {
  return normalized.replace("/", "").toUpperCase();
}

/** Gate spot: BTC_USDT */
export function toGateSymbol(normalized: string): string {
  const [base, quote] = normalized.split("/");
  return `${base}_${quote}`.toUpperCase();
}

/** BingX spot: BTC-USDT */
export function toBingxSymbol(normalized: string): string {
  const [base, quote] = normalized.split("/");
  return `${base}-${quote}`.toUpperCase();
}

/** OKX spot: BTC-USDT */
export function toOkxSymbol(normalized: string): string {
  const [base, quote] = normalized.split("/");
  return `${base}-${quote}`.toUpperCase();
}

/** KuCoin spot symbols match OKX shape: BTC-USDT */
export function toKucoinSymbol(normalized: string): string {
  return toOkxSymbol(normalized);
}

/** Bitunix spot: BTCUSDT (strip slash) */
export function toBitunixSymbol(normalized: string): string {
  return normalized.replace("/", "").toUpperCase();
}

/** CoinW spot: BTC_USDT (same shape as Gate) */
export function toCoinwSymbol(normalized: string): string {
  return toGateSymbol(normalized);
}

/** Phemex spot: sBTCUSDT (leading lowercase `s` + compact BASEQUOTE) */
export function toPhemexSymbol(normalized: string): string {
  let body = normalized.trim();
  // Already Phemex form uses lowercase s prefix (sBTCUSDT); strip once.
  if (body.startsWith("s")) body = body.slice(1);
  return `s${body.replace(/[/_-]/g, "").toUpperCase()}`;
}

/** Phemex sBTCUSDT → CAD BTC/USDT */
export function fromPhemexSymbol(phemex: string): string {
  let s = phemex.trim();
  if (s.startsWith("s") || s.startsWith("S")) s = s.slice(1);
  return normalizeSymbol(s);
}

/** XT spot: btc_usdt (lowercase base_quote) */
export function toXtSymbol(normalized: string): string {
  const s = normalized.trim();
  if (s.includes("/")) {
    const [base, quote] = s.split("/");
    return `${base}_${quote}`.toLowerCase();
  }
  if (s.includes("_")) return s.toLowerCase();
  const upper = s.replace(/-/g, "").toUpperCase();
  for (const q of QUOTES) {
    if (upper.endsWith(q) && upper.length > q.length) {
      return `${upper.slice(0, -q.length)}_${q}`.toLowerCase();
    }
  }
  return s.toLowerCase();
}

/** XT btc_usdt → CAD BTC/USDT */
export function fromXtSymbol(xt: string): string {
  return normalizeSymbol(xt.replace(/_/g, "/"));
}

/** BloFin spot: BTC-USDT (OKX-style) */
export function toBlofinSymbol(normalized: string): string {
  return toOkxSymbol(normalized);
}

/** BloFin BTC-USDT → CAD BTC/USDT */
export function fromBlofinSymbol(blofin: string): string {
  return normalizeSymbol(blofin.replace(/-/g, "/"));
}

export function toExchangeSymbol(
  exchange: ExchangeId,
  normalized: string,
): string {
  switch (exchange) {
    case "bybit":
      return toBybitSymbol(normalized);
    case "gate":
      return toGateSymbol(normalized);
    case "bingx":
      return toBingxSymbol(normalized);
    case "okx":
      return toOkxSymbol(normalized);
    case "kucoin":
      return toKucoinSymbol(normalized);
    case "bitunix":
      return toBitunixSymbol(normalized);
    case "coinw":
      return toCoinwSymbol(normalized);
    case "phemex":
      return toPhemexSymbol(normalized);
    case "xt":
      return toXtSymbol(normalized);
    case "blofin":
      return toBlofinSymbol(normalized);
  }
}

// --- Exchange / book status ---

export type ExchangeId =
  | "bybit"
  | "gate"
  | "bingx"
  | "okx"
  | "kucoin"
  | "bitunix"
  | "coinw"
  | "phemex"
  | "xt"
  | "blofin";

/**
 * Live board / balances / equalize — CORE4 only (MIDAS 2.0).
 * Satellite ids (bitunix/coinw/phemex/xt/blofin) + kucoin kept on ExchangeId
 * for legacy rows / fee tables, but are not live venues.
 */
export const EXCHANGE_IDS: ExchangeId[] = [
  "bybit",
  "gate",
  "bingx",
  "okx",
];

export type ExchangeHealth = "online" | "degraded" | "down" | "reconnecting";

export interface ExchangeStatus {
  id: ExchangeId;
  health: ExchangeHealth;
  ping_ms: number | null;
  last_tick_at: number | null;
  last_error: string | null;
  mode?: "live" | "mock";
}

export interface BookLevel {
  price: number;
  qty: number;
}

export interface OrderBook {
  exchange: ExchangeId;
  symbol: string; // BASE/QUOTE
  bids: BookLevel[]; // best first (desc)
  asks: BookLevel[]; // best first (asc)
  ts: number;
}

/** Compact top-of-book view derived from OrderBook (UI quotes). */
export interface TopOfBook {
  exchange: ExchangeId;
  symbol: string;
  bid: number;
  ask: number;
  bid_qty: number;
  ask_qty: number;
  ts: number;
}

export function topOfBookFromOrderBook(book: OrderBook): TopOfBook | null {
  const bid = book.bids[0];
  const ask = book.asks[0];
  if (!bid || !ask) return null;
  return {
    exchange: book.exchange,
    symbol: book.symbol,
    bid: bid.price,
    ask: ask.price,
    bid_qty: bid.qty,
    ask_qty: ask.qty,
    ts: book.ts,
  };
}

// --- Spreads ---

/** Risk / timing markers (TZ §7.5). Wallet markers from wallet-worker. */
export type SpreadMarker =
  | "CLEAR"
  | "CAUTION"
  | "BLOCK"
  | "FAST"
  | "STABLE"
  | "THIN"
  | "STALE"
  | "INSUFFICIENT"
  | "BAL_STALE"
  | "GAS_HIGH"
  | "WITHDRAW_UNKNOWN"
  | "WITHDRAW_CLOSED"
  | "DEPOSIT_CLOSED"
  | "NO_ROUTE"
  | "FEE_HIGH"
  | "BELOW_MIN_WD";

export const SPREAD_MARKERS: SpreadMarker[] = [
  "CLEAR",
  "CAUTION",
  "BLOCK",
  "FAST",
  "STABLE",
  "THIN",
  "STALE",
  "INSUFFICIENT",
  "BAL_STALE",
  "GAS_HIGH",
  "WITHDRAW_UNKNOWN",
  "WITHDRAW_CLOSED",
  "DEPOSIT_CLOSED",
  "NO_ROUTE",
  "FEE_HIGH",
  "BELOW_MIN_WD",
];

export interface SpreadLeg {
  exchange: ExchangeId;
  side: "buy" | "sell";
  vwap: number;
  filled_usdt: number;
  thin: boolean;
}

export type FeeSource = "wallet" | "pct_fallback" | "unknown";

export interface SpreadRow {
  id: string;
  symbol: string;
  buy_exchange: ExchangeId;
  sell_exchange: ExchangeId;
  buy_vwap: number;
  sell_vwap: number;
  gross_pct: number;
  net_pct: number;
  fees_pct: number;
  interest: number;
  markers: SpreadMarker[];
  notional_usdt: number;
  ts: number;
  stale: boolean;
  thin: boolean;
  /** First time this spread id was seen (ms); for FAST/STABLE lifetime. */
  first_seen_at?: number;
  /** Best transfer route (enriched by UI/gateway from wallet-worker). */
  transfer?: TransferRoute | null;
  /** Absolute withdraw fee used in net (USDT), when known. */
  withdraw_fee_usdt?: number | null;
  /** How withdraw fee was applied in enriched net. */
  fee_source?: FeeSource;
  /** USDT top-up fee baked into board net (0 if buy already funded). */
  rebalance_fee_usdt?: number | null;
  /** Inventory readiness vs reference notional. */
  inventory_coverage?:
    | "ok"
    | "needs_rebalance"
    | "insufficient"
    | "fee_unknown";
  /** Click-priority 0–100 (board enrichment). */
  priority_score?: number | null;
  /** 1..3 = «первым» badge; unset = not in top. */
  priority_rank?: number | null;
  /** Short reasons for priority tooltip. */
  priority_reasons?: string[] | null;
}

export function makeSpreadId(
  buy: ExchangeId,
  sell: ExchangeId,
  symbol: string,
): string {
  return `${buy}>${sell}:${symbol}`;
}

// --- Fees ---

export interface FeeTable {
  /** taker fee as fraction, e.g. 0.001 = 0.1% */
  taker: Record<ExchangeId, number>;
  /** optional withdraw/network fee as % of notional (bootstrap) */
  withdraw_pct: number;
}

export const DEFAULT_FEE_TABLE: FeeTable = {
  taker: {
    bybit: 0.001,
    gate: 0.002,
    bingx: 0.001,
    okx: 0.001,
    kucoin: 0.001,
    bitunix: 0.001,
    coinw: 0.001,
    phemex: 0.001,
    xt: 0.002,
    blofin: 0.001,
  },
  withdraw_pct: 0,
};

// --- VWAP / executable depth ---

export interface VwapResult {
  vwap: number;
  filled_usdt: number;
  thin: boolean;
}

/** Walk asks to buy `notionalUsdt` worth of base. */
export function vwapBuy(asks: BookLevel[], notionalUsdt: number): VwapResult {
  return walkBook(asks, notionalUsdt);
}

/** Walk bids to sell base worth ~`notionalUsdt` at mid/ask reference. */
export function vwapSell(bids: BookLevel[], notionalUsdt: number): VwapResult {
  return walkBook(bids, notionalUsdt);
}

function walkBook(levels: BookLevel[], notionalUsdt: number): VwapResult {
  if (!levels.length || notionalUsdt <= 0) {
    return { vwap: 0, filled_usdt: 0, thin: true };
  }
  let remaining = notionalUsdt;
  let cost = 0;
  let qty = 0;
  for (const lvl of levels) {
    if (remaining <= 0) break;
    if (!(lvl.price > 0) || !(lvl.qty > 0)) continue;
    const levelUsdt = lvl.price * lvl.qty;
    const takeUsdt = Math.min(remaining, levelUsdt);
    const takeQty = takeUsdt / lvl.price;
    cost += takeUsdt;
    qty += takeQty;
    remaining -= takeUsdt;
  }
  if (qty <= 0) return { vwap: 0, filled_usdt: 0, thin: true };
  const vwap = cost / qty;
  const thin = remaining > notionalUsdt * 0.01; // >1% unfilled
  return { vwap, filled_usdt: cost, thin };
}

export function computeNetSpreadPct(params: {
  buyVwap: number;
  sellVwap: number;
  buyFee: number;
  sellFee: number;
  /** Legacy fixed withdraw as fraction of notional (fallback). */
  withdrawPct: number;
  /** Absolute withdraw fee in USDT (preferred when known). */
  withdrawFeeUsdt?: number | null;
  notionalUsdt?: number;
}): { gross_pct: number; fees_pct: number; net_pct: number } {
  const {
    buyVwap,
    sellVwap,
    buyFee,
    sellFee,
    withdrawPct,
    withdrawFeeUsdt,
    notionalUsdt,
  } = params;
  if (!(buyVwap > 0) || !(sellVwap > 0)) {
    return { gross_pct: 0, fees_pct: 0, net_pct: 0 };
  }
  const absPct =
    withdrawFeeUsdt != null &&
    withdrawFeeUsdt >= 0 &&
    notionalUsdt != null &&
    notionalUsdt > 0
      ? withdrawFeeUsdt / notionalUsdt
      : withdrawPct;
  const buyEff = buyVwap * (1 + buyFee);
  const sellEff = sellVwap * (1 - sellFee);
  const gross_pct = ((sellVwap - buyVwap) / buyVwap) * 100;
  const fees_pct = (buyFee + sellFee + absPct) * 100;
  const net_pct = ((sellEff - buyEff) / buyEff) * 100 - absPct * 100;
  return { gross_pct, fees_pct, net_pct };
}

/**
 * Adjust parser net/fees with live withdraw fee (USDT), or keep pct fallback.
 * Assumes parser `withdraw_pct` is already baked into net/fees when using fallback.
 */
export function applyWithdrawFeeToSpread(params: {
  netPct: number;
  feesPct: number;
  notionalUsdt: number;
  /** Absolute fee from wallet route; null/undefined → unknown or fallback. */
  withdrawFeeUsdt?: number | null;
  /** If wallet fee missing, treat parser fees as already including this pct (fraction). */
  parserWithdrawPct?: number;
}): {
  net_pct: number;
  fees_pct: number;
  withdraw_fee_usdt: number | null;
  fee_source: FeeSource;
} {
  const {
    netPct,
    feesPct,
    notionalUsdt,
    withdrawFeeUsdt,
    parserWithdrawPct = 0,
  } = params;

  if (
    withdrawFeeUsdt != null &&
    Number.isFinite(withdrawFeeUsdt) &&
    withdrawFeeUsdt >= 0 &&
    notionalUsdt > 0
  ) {
    // Remove parser pct fallback if any, then apply absolute fee.
    const withoutPctNet = netPct + parserWithdrawPct * 100;
    const withoutPctFees = Math.max(0, feesPct - parserWithdrawPct * 100);
    const feePct = (withdrawFeeUsdt / notionalUsdt) * 100;
    return {
      net_pct: withoutPctNet - feePct,
      fees_pct: withoutPctFees + feePct,
      withdraw_fee_usdt: withdrawFeeUsdt,
      fee_source: "wallet",
    };
  }

  if (parserWithdrawPct > 0) {
    return {
      net_pct: netPct,
      fees_pct: feesPct,
      withdraw_fee_usdt:
        notionalUsdt > 0 ? parserWithdrawPct * notionalUsdt : null,
      fee_source: "pct_fallback",
    };
  }

  return {
    net_pct: netPct,
    fees_pct: feesPct,
    withdraw_fee_usdt: null,
    fee_source: "unknown",
  };
}

export interface DepthQuote {
  notional_usdt: number;
  buy_vwap: number;
  sell_vwap: number;
  gross_pct: number;
  fees_pct: number;
  net_pct: number;
  thin: boolean;
  withdraw_fee_usdt: number | null;
}

/** VWAP + net at an arbitrary notional from two order books. */
export function quoteSpreadAtNotional(params: {
  buyAsks: BookLevel[];
  sellBids: BookLevel[];
  notionalUsdt: number;
  buyFee: number;
  sellFee: number;
  withdrawFeeUsdt?: number | null;
  withdrawPct?: number;
}): DepthQuote {
  const buy = vwapBuy(params.buyAsks, params.notionalUsdt);
  const sell = vwapSell(params.sellBids, params.notionalUsdt);
  const { gross_pct, fees_pct, net_pct } = computeNetSpreadPct({
    buyVwap: buy.vwap,
    sellVwap: sell.vwap,
    buyFee: params.buyFee,
    sellFee: params.sellFee,
    withdrawPct: params.withdrawPct ?? 0,
    withdrawFeeUsdt: params.withdrawFeeUsdt,
    notionalUsdt: params.notionalUsdt,
  });
  return {
    notional_usdt: params.notionalUsdt,
    buy_vwap: buy.vwap,
    sell_vwap: sell.vwap,
    gross_pct,
    fees_pct,
    net_pct,
    thin: buy.thin || sell.thin || !(buy.vwap > 0) || !(sell.vwap > 0),
    withdraw_fee_usdt:
      params.withdrawFeeUsdt != null && Number.isFinite(params.withdrawFeeUsdt)
        ? params.withdrawFeeUsdt
        : null,
  };
}

export type SuggestedAmountCappedBy =
  | "balance"
  | "depth"
  | "rails"
  | "min_net"
  | "none";

export interface SuggestRoundAmountInput {
  buyAsks: BookLevel[];
  sellBids: BookLevel[];
  buyFee: number;
  sellFee: number;
  withdrawFeeUsdt: number | null;
  withdrawPct?: number;
  /** Live min_net threshold (e.g. -0.2). */
  minNetPct: number;
  /** Cap from free USDT (buy ± donors). */
  balanceCapUsdt: number;
  /** Cap from smoke / max_notional / daily remaining. */
  railCapUsdt: number;
  /** Floor — below this return 0. */
  minAmountUsdt?: number;
}

export interface SuggestRoundAmountResult {
  amount_usdt: number;
  /** Approx max notional both books can fill (≥99%). */
  book_fillable_usdt: number;
  capped_by: SuggestedAmountCappedBy;
}

function bookNotionalUsdt(levels: BookLevel[]): number {
  let sum = 0;
  for (const lvl of levels) {
    if (!(lvl.price > 0) || !(lvl.qty > 0)) continue;
    sum += lvl.price * lvl.qty;
  }
  return sum;
}

/** Round suggestion for the amount field (integer ≥10, else 1 decimal). */
export function formatSuggestedAmount(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "0";
  if (n >= 10) return String(Math.floor(n));
  return String(Math.round(n * 10) / 10);
}

function roundSuggestedAmount(n: number): number {
  if (!(n > 0) || !Number.isFinite(n)) return 0;
  if (n >= 10) return Math.floor(n);
  return Math.round(n * 10) / 10;
}

function suggestQuoteOk(
  input: SuggestRoundAmountInput,
  notional: number,
): { ok: boolean; thin: boolean; net: number } {
  const q = quoteSpreadAtNotional({
    buyAsks: input.buyAsks,
    sellBids: input.sellBids,
    notionalUsdt: notional,
    buyFee: input.buyFee,
    sellFee: input.sellFee,
    withdrawFeeUsdt: input.withdrawFeeUsdt,
    withdrawPct: input.withdrawPct ?? 0,
  });
  return {
    ok: !q.thin && q.net_pct >= input.minNetPct - 1e-9,
    thin: q.thin,
    net: q.net_pct,
  };
}

function pickSuggestedCappedBy(
  input: SuggestRoundAmountInput,
  amount: number,
  bookFillable: number,
): SuggestedAmountCappedBy {
  const bal = Math.max(0, input.balanceCapUsdt);
  const rail = Math.max(0, input.railCapUsdt);
  const eps = Math.max(1, amount * 0.02);
  if (amount + eps >= bookFillable * 0.99) return "depth";
  if (amount + eps >= bal) return "balance";
  if (amount + eps >= rail) return "rails";
  const probe = suggestQuoteOk(
    input,
    Math.min(bal, rail, bookFillable * 0.99),
  );
  if (!probe.ok && !probe.thin) return "min_net";
  if (!probe.ok) return "depth";
  return "none";
}

/**
 * Max practical round size: fills both books (not thin), net ≥ minNet,
 * capped by balance and rails. Pure — safe to call from gateway preview.
 */
export function suggestRoundAmountUsdt(
  input: SuggestRoundAmountInput,
): SuggestRoundAmountResult {
  const minAmt = input.minAmountUsdt ?? 5;
  const bookBuy = bookNotionalUsdt(input.buyAsks);
  const bookSell = bookNotionalUsdt(input.sellBids);
  const bookFillable = Math.min(bookBuy, bookSell);
  const rawCap = Math.min(
    Math.max(0, input.balanceCapUsdt),
    Math.max(0, input.railCapUsdt),
    bookFillable > 0 ? bookFillable : 0,
  );

  if (!(rawCap >= minAmt) || !(bookFillable >= minAmt)) {
    return {
      amount_usdt: 0,
      book_fillable_usdt: roundSuggestedAmount(bookFillable),
      capped_by: "none",
    };
  }

  // Headroom so VWAP walk doesn't trip the 1% thin threshold at the edge.
  let hi = Math.min(rawCap, bookFillable * 0.99);
  let lo = minAmt;

  const atHi = suggestQuoteOk(input, hi);
  if (atHi.ok) {
    const amount = roundSuggestedAmount(hi);
    return {
      amount_usdt: amount,
      book_fillable_usdt: roundSuggestedAmount(bookFillable),
      capped_by: pickSuggestedCappedBy(input, amount, bookFillable),
    };
  }

  const atLo = suggestQuoteOk(input, lo);
  if (!atLo.ok) {
    return {
      amount_usdt: 0,
      book_fillable_usdt: roundSuggestedAmount(bookFillable),
      capped_by: atLo.thin ? "depth" : "min_net",
    };
  }

  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (suggestQuoteOk(input, mid).ok) lo = mid;
    else hi = mid;
    if (hi - lo < 0.25) break;
  }

  const amount = roundSuggestedAmount(lo);
  if (amount < minAmt) {
    return {
      amount_usdt: 0,
      book_fillable_usdt: roundSuggestedAmount(bookFillable),
      capped_by: "depth",
    };
  }

  return {
    amount_usdt: amount,
    book_fillable_usdt: roundSuggestedAmount(bookFillable),
    capped_by: pickSuggestedCappedBy(input, amount, bookFillable),
  };
}

export function interestScore(opts: {
  netPct: number;
  thin: boolean;
  stale: boolean;
  insufficient?: boolean;
  balStale?: boolean;
}): number {
  const liquidityOk = opts.thin ? 0 : 1;
  const freshness = opts.stale ? 0 : 1;
  const risk =
    (opts.thin ? 2 : 0) +
    (opts.stale ? 3 : 0) +
    (opts.insufficient ? 4 : 0) +
    (opts.balStale ? 1.5 : 0);
  return (
    1.5 * opts.netPct + 0.8 * liquidityOk + 0.5 * freshness - 0.7 * risk
  );
}

/**
 * Enrich parser markers with balance / lifetime context (UI + future gateway).
 * Does not mutate the input row.
 */
export function enrichSpreadMarkers(
  row: SpreadRow,
  ctx: {
    balances?: BalancesAggregate | null;
    now?: number;
    /** ms — opportunities younger than this get FAST */
    fastMs?: number;
    /** ms — opportunities older than this get STABLE */
    stableMs?: number;
    /** BAL_STALE → BLOCK (true) or warn-only (false) */
    balStaleBlocks?: boolean;
    /** Any chain above gas threshold */
    gasHigh?: boolean;
    /** Withdraw status unknown (TTL expired) — prefer `transfer` when available */
    withdrawUnknown?: boolean;
    /** Live transfer route from wallet-worker */
    transfer?: TransferRoute | null;
  } = {},
): SpreadMarker[] {
  const now = ctx.now ?? Date.now();
  const fastMs = ctx.fastMs ?? 25_000;
  const stableMs = ctx.stableMs ?? 120_000;
  const set = new Set<SpreadMarker>(row.markers);

  if (row.stale) set.add("STALE");
  if (row.thin) set.add("THIN");

  const first = row.first_seen_at ?? row.ts;
  const life = Math.max(0, now - first);
  if (life > 0 && life < fastMs) set.add("FAST");
  if (life >= stableMs) set.add("STABLE");

  const bal = ctx.balances;
  if (bal?.stale) set.add("BAL_STALE");
  if (ctx.gasHigh) set.add("GAS_HIGH");

  const transfer = ctx.transfer ?? row.transfer ?? null;
  if (transfer) {
    switch (transfer.reason) {
      case "ok":
        if (transfer.fee_usdt == null && row.fee_source !== "pct_fallback") {
          // Route open but fee not priced → don't paint CLEAR
          set.add("CAUTION");
          set.delete("CLEAR");
        }
        break;
      case "withdraw_closed":
        set.add("WITHDRAW_CLOSED");
        break;
      case "deposit_closed":
        set.add("DEPOSIT_CLOSED");
        break;
      case "no_common_network":
        set.add("NO_ROUTE");
        break;
      case "fee_too_high":
        set.add("FEE_HIGH");
        break;
      case "below_withdraw_min":
        set.add("BELOW_MIN_WD");
        break;
      case "stale":
      case "unknown":
        set.add("WITHDRAW_UNKNOWN");
        break;
    }
  } else if (ctx.withdrawUnknown) {
    set.add("WITHDRAW_UNKNOWN");
  }

  /** Only hard-block when total free USDT across venues cannot fund notional.
   * Partial buy free → rebalance (fee already in board net), not INSUFFICIENT. */
  let insufficient = false;
  const coverage = row.inventory_coverage;
  if (coverage === "insufficient") {
    insufficient = true;
    set.add("INSUFFICIENT");
  } else if (bal && coverage == null) {
    let totalFree = 0;
    for (const ex of EXCHANGE_IDS) {
      totalFree += bal.exchanges[ex]?.free_usdt ?? 0;
    }
    if (totalFree + 1e-9 < row.notional_usdt) {
      insufficient = true;
      set.add("INSUFFICIENT");
    }
  }

  if (coverage === "fee_unknown") {
    // Need top-up but USDT route fee unknown — don't paint as clear profit.
    set.add("CAUTION");
    set.delete("CLEAR");
  }

  const walletBlock =
    set.has("WITHDRAW_CLOSED") ||
    set.has("DEPOSIT_CLOSED") ||
    set.has("NO_ROUTE") ||
    set.has("FEE_HIGH") ||
    set.has("BELOW_MIN_WD");

  const hardBlock =
    set.has("STALE") ||
    insufficient ||
    walletBlock ||
    (set.has("BAL_STALE") && (ctx.balStaleBlocks ?? false));
  if (hardBlock) {
    set.add("BLOCK");
    set.delete("CLEAR");
  } else if (
    !set.has("THIN") &&
    !set.has("CAUTION") &&
    !set.has("BAL_STALE") &&
    !set.has("INSUFFICIENT") &&
    !set.has("GAS_HIGH") &&
    !set.has("WITHDRAW_UNKNOWN") &&
    row.net_pct > 0
  ) {
    set.add("CLEAR");
    set.delete("CAUTION");
  } else if (!set.has("CLEAR") && !set.has("BLOCK")) {
    set.add("CAUTION");
  }

  const order: SpreadMarker[] = [
    "BLOCK",
    "WITHDRAW_CLOSED",
    "DEPOSIT_CLOSED",
    "NO_ROUTE",
    "FEE_HIGH",
    "BELOW_MIN_WD",
    "INSUFFICIENT",
    "STALE",
    "BAL_STALE",
    "THIN",
    "CAUTION",
    "CLEAR",
    "FAST",
    "STABLE",
    "GAS_HIGH",
    "WITHDRAW_UNKNOWN",
  ];
  return order.filter((m) => set.has(m));
}

// --- WS protocol ---

export type WsServerMessage =
  | SnapshotMessage
  | DeltaMessage
  | PongMessage
  | ServerRestartingMessage;

export type WsClientMessage =
  | { type: "subscribe" }
  | { type: "pong"; id?: number }
  | { type: "ping"; id?: number }
  | { type: "resume"; last_seq: number };

export interface QuoteRow {
  id: string;
  exchange: ExchangeId;
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  ts: number;
}

// --- Balances (stage 4) ---

export interface BalanceAsset {
  asset: string;
  free: number;
  locked: number;
  total: number;
  usdt_rate: number;
  usdt_value: number;
  rate_ts: number;
  rate_degraded?: boolean;
}

export interface ExchangeBalances {
  exchange: ExchangeId;
  equity_usdt: number;
  free_usdt: number;
  assets: BalanceAsset[];
  taken_at: number;
  stale: boolean;
  mode?: "live" | "mock";
}

export interface BalancesAggregate {
  total_equity_usdt: number;
  total_free_usdt: number;
  reference_notional_usdt: number;
  reference_notional_mode: "auto" | "fixed";
  taken_at: number;
  stale: boolean;
  exchanges: Record<string, ExchangeBalances>;
}

export type ChainId = "arbitrum" | "base" | "bsc" | "polygon";

export const CHAIN_IDS: ChainId[] = [
  "arbitrum",
  "base",
  "bsc",
  "polygon",
];

/** Zone B gas row (Gwei + USD estimate for a typical swap). */
export interface GasRow {
  chain: ChainId;
  /** Native gas price in Gwei */
  gwei: number;
  /** Native token mid in USDT (ETH/BNB) */
  native_usdt: number;
  /** Estimated swap cost in USDT (typical DEX swap gas units) */
  swap_estimate_usdt: number;
  /** Above chain threshold → GAS_HIGH */
  high: boolean;
  stale: boolean;
  ts: number;
  mode?: "live" | "mock";
}

export interface SnapshotMessage {
  type: "snapshot";
  seq: number;
  server_time: number;
  exchanges: ExchangeStatus[];
  quotes: QuoteRow[];
  gas: GasRow[];
  /** Wallet deposit/withdraw status per exchange+asset (from wallet-worker). */
  wallets: WalletAssetStatus[];
  spreads: SpreadRow[];
  balances: BalancesAggregate;
  /** @deprecated use pnl.day — kept for older clients */
  pnl_today_usdt: number;
  active_trade: ExecutedTrade | null;
  pnl: PnlSummary;
  /** Clock-skew hint for clients (ms); optional */
  server_time_hint?: number;
}

export type TradeStatus =
  | "in_progress"
  | "completed"
  | "abandoned"
  | "failed";

export type TradeKind = "manual" | "guided";

export type GuidedRoundMode = "paper" | "live";

/** Guided round state machine. */
export type GuidedRoundState =
  | "draft"
  | "preflight_ok"
  | "rebalancing"
  | "awaiting_rebalance_deposit"
  | "buying"
  | "buy_filled"
  | "awaiting_withdraw_confirm"
  | "withdrawing"
  | "awaiting_deposit"
  | "selling"
  | "sell_filled"
  | "equalizing"
  | "awaiting_equalize_deposits"
  | "reconciling"
  | "completed"
  | "failed"
  | "aborted"
  | "aborted_unwound"
  | "failed_unwound"
  | "needs_attention";

export type RoundCoverage = "ok" | "needs_rebalance" | "insufficient";

export interface RebalancePlanSource {
  exchange: ExchangeId;
  amount_usdt: number;
  network: string;
  fee_usdt: number | null;
}

export interface RebalancePlan {
  asset: "USDT";
  need_usdt: number;
  mode: "equal_split" | "pick_sources";
  sources: RebalancePlanSource[];
}

export interface RoundBalanceSlice {
  exchange: ExchangeId;
  free_usdt: number;
}

export interface RoundQuoteSummary {
  expected_net_usdt: number;
  expected_net_pct: number;
  thin: boolean;
  withdraw_fee_usdt: number | null;
  rebalance_fee_usdt: number;
}

export interface RoundPreview {
  ok: boolean;
  buy_exchange: ExchangeId;
  sell_exchange: ExchangeId;
  symbol: string;
  network: string | null;
  network_label: string | null;
  amount_usdt: number;
  balances: {
    buy_free_usdt: number;
    others: RoundBalanceSlice[];
    others_total_usdt: number;
  };
  coverage: RoundCoverage;
  rebalance_plan: RebalancePlan | null;
  quote: RoundQuoteSummary | null;
  blockers: string[];
  warnings: string[];
  mode: GuidedRoundMode;
  requires_warn_confirm: boolean;
  warn_notional_usdt: number;
  max_notional_usdt: number;
  max_daily_notional_usdt: number;
  daily_used_usdt: number;
  daily_remaining_usdt: number;
  kill_switch: boolean;
  /** Ops hardening: Go/No-Go live readiness. */
  live_go: boolean;
  smoke_max_notional_usdt: number;
  /**
   * Best practical amount for this spread: balance ∩ book (!thin, net≥min) ∩ rails.
   * 0 = no useful suggestion.
   */
  suggested_amount_usdt: number;
  suggested_capped_by: SuggestedAmountCappedBy;
  /** Approx fillable notional from both books (informational). */
  book_fillable_usdt: number;
}

/** Spot / rebalance leg snapshot stored on guided trades (stage 2+). */
export interface GuidedTradeLegs {
  buy?: {
    client_order_id?: string;
    order_id?: string;
    qty?: number;
    price?: number;
    fee_usdt?: number;
    exchange?: ExchangeId;
  };
  unwind?: {
    client_order_id?: string;
    order_id?: string;
    qty?: number;
    price?: number;
    fee_usdt?: number;
    exchange?: ExchangeId;
  };
  rebalance?: Array<{
    exchange: ExchangeId;
    amount_usdt: number;
    network: string;
    address?: string;
    withdraw_id?: string;
    status?: string;
    tx_id?: string | null;
    fee_usdt?: number;
  }>;
  deposit_target?: {
    exchange: ExchangeId;
    address: string;
    network: string;
    tag?: string | null;
  };
  /** Preview withdraw fee at round start (USDT), for spike compare at confirm. */
  fee_quote?: {
    withdraw_fee_usdt: number | null;
    network?: string | null;
    /** Epoch ms when quote was taken (preview fallback TTL). */
    quoted_at?: number;
    /** How fee was accepted at last check (live | preview_fallback). */
    fee_source?: string;
  };
  /** Asset withdraw buy→sell (stage 4) */
  asset_withdraw?: {
    exchange: ExchangeId;
    asset: string;
    amount: number;
    network: string;
    address: string;
    address_masked?: string;
    withdraw_id?: string;
    status?: string;
    tx_id?: string | null;
    /** Epoch ms when withdraw API accepted (AP1 transfer latency). */
    sent_at?: number;
    /** Live fee in coin units at last refresh */
    fee_coin?: number | null;
    /** Live fee in USDT at last refresh */
    fee_usdt?: number | null;
    fee_checked_at?: number;
  };
  /** Snapshot on sell venue when withdraw is sent — credit = free − baseline */
  deposit_watch?: {
    asset: string;
    expect_qty: number;
    baseline_free: number;
    sell_exchange: ExchangeId;
    started_at: number;
    /** Epoch ms when deposit credit detected (AP1). */
    credited_at?: number;
  };
  sell?: {
    client_order_id?: string;
    order_id?: string;
    qty?: number;
    price?: number;
    fee_usdt?: number;
    exchange?: ExchangeId;
  };
  /** Post-sell USDT equalize plan (shadow or live). */
  equalize?: EqualizePlan;
  /** Fee-aware PnL split (arb vs inventory). See guidedPnl. */
  pnl?: {
    basis?:
      | "preview_freeze"
      | "partial"
      | "mtm"
      | "legs"
      | "equity"
      | "mixed";
    expected_usdt?: number | null;
    expected_pct?: number | null;
    running_usdt?: number | null;
    running_pct?: number | null;
    arb_usdt: number | null;
    rebalance_fee_usdt: number;
    withdraw_fee_usdt?: number;
    spot_fees_usdt?: number;
    equalize_fee_usdt: number;
    net_usdt: number | null;
    equity_delta_usdt?: number | null;
    delta_vs_expected_usdt?: number | null;
    note?: string | null;
  };
}

export interface AddressBookEntry {
  id: string;
  exchange: ExchangeId;
  asset: string;
  network: string;
  address: string;
  tag: string | null;
  label: string | null;
  verified_at: number;
}

export interface ExecutedTrade {
  id: string;
  user_id: string;
  spread_id: string;
  symbol: string;
  buy_exchange: ExchangeId;
  sell_exchange: ExchangeId;
  notional_usdt: number;
  net_pct_at_take: number | null;
  status: TradeStatus;
  checklist: Record<string, boolean>;
  balance_before_usdt: number | null;
  balance_after_usdt: number | null;
  realized_pnl_usdt: number | null;
  balance_warning: string | null;
  started_at: number;
  ended_at: number | null;
  notes: string | null;
  /** manual = legacy take; guided = human-gated round */
  kind: TradeKind;
  guided_state: GuidedRoundState | null;
  mode: GuidedRoundMode | null;
  network: string | null;
  network_label: string | null;
  expected_net_usdt: number | null;
  expected_net_pct: number | null;
  rebalance_plan: RebalancePlan | null;
  step_index: number | null;
  step_label: string | null;
  legs: GuidedTradeLegs | null;
  client_buy_order_id: string | null;
  buy_order_id: string | null;
  buy_fill_qty: number | null;
  buy_fill_price: number | null;
  buy_fee_usdt: number | null;
  mid_at_confirm: number | null;
  failure_reason: string | null;
  unwind_confirm_required: boolean;
  withdraw_address: string | null;
  withdraw_network: string | null;
  asset_withdraw_id: string | null;
}

export interface PnlSummary {
  day_usdt: number;
  week_usdt: number;
  month_usdt: number;
  timezone: string;
  trades_completed: number;
  trades_in_progress: number;
  win_rate: number | null;
  avg_duration_s: number | null;
  avg_net_pct: number | null;
}

export function emptyPnlSummary(timezone = "Asia/Ho_Chi_Minh"): PnlSummary {
  return {
    day_usdt: 0,
    week_usdt: 0,
    month_usdt: 0,
    timezone,
    trades_completed: 0,
    trades_in_progress: 0,
    win_rate: null,
    avg_duration_s: null,
    avg_net_pct: null,
  };
}

export type DeltaOp =
  | { op: "upsert"; entity: "exchange"; id: string; data: ExchangeStatus }
  | { op: "upsert"; entity: "quote"; id: string; data: QuoteRow }
  | { op: "remove"; entity: "quote"; id: string }
  | { op: "upsert"; entity: "spread"; id: string; data: SpreadRow }
  | { op: "remove"; entity: "spread"; id: string }
  | { op: "upsert"; entity: "balances"; id: "aggregate"; data: BalancesAggregate }
  | {
      op: "upsert";
      entity: "balances";
      id: ExchangeId;
      data: ExchangeBalances;
    }
  | { op: "upsert"; entity: "trade"; id: string; data: ExecutedTrade }
  | { op: "remove"; entity: "trade"; id: string }
  | { op: "upsert"; entity: "pnl"; id: "summary"; data: PnlSummary }
  | { op: "upsert"; entity: "gas"; id: string; data: GasRow }
  | { op: "upsert"; entity: "wallet"; id: string; data: WalletAssetStatus }
  | { op: "remove"; entity: "wallet"; id: string };

export interface DeltaMessage {
  type: "delta";
  seq: number;
  ops: DeltaOp[];
}

export interface PongMessage {
  type: "pong";
  server_time: number;
  /** Echo of client ping id when present — ignore unmatched for clock math. */
  ping_id?: number;
}

export interface ServerRestartingMessage {
  type: "server_restarting";
}

// --- Redis key helpers ---

export const RedisKeys = {
  book: (exchange: string, symbol: string) => `book:${exchange}:${symbol}`,
  exchangeStatus: (id: string) => `exchange:${id}:status`,
  exchangeHeartbeat: (id: string) => `exchange:${id}:heartbeat`,
  spread: (id: string) => `spread:${id}`,
  spreadsIndex: "spreads:index",
  configRuntime: "config:runtime",
  balances: (exchange: string) => `balances:${exchange}`,
  balancesAggregate: "balances:aggregate",
  /** Last USDT equalize plan JSON (EqualizePlan) per user */
  equalizePlan: (userId: string) => `equalize:plan:${userId}`,
  ratesAssetUsdt: "rates:asset_usdt",
  tradeLock: (spreadId: string) => `lock:trade:${spreadId}`,
  activeTrade: (userId: string) => `trade:active:${userId}`,
  gas: (chain: string) => `gas:${chain}`,
  gasIndex: "gas:index",
  /** Wallet status for exchange+asset (JSON WalletAssetStatus) */
  wallet: (exchange: string, asset: string) =>
    `wallet:${exchange}:${asset.toUpperCase()}`,
  walletIndex: "wallet:index",
  /** JSON FeeTable published by balance-worker (account rates) or admin */
  fees: "config:fees",
  /** Hash: per-venue balance_source (ws|rest|rest_safety) + updated_at */
  balanceSources: "balance:sources",
} as const;

export const RedisChannels = {
  status: "pub:status",
  books: "pub:books",
  spreads: "pub:spreads",
  balances: "pub:balances",
  balancesCmd: "pub:balances:cmd",
  credentials: "pub:credentials",
  trades: "pub:trades",
  gas: "pub:gas",
  wallet: "pub:wallet",
  /** Force wallet-worker poll (fee / network status refresh). */
  walletCmd: "pub:wallet:cmd",
  /** Balance WS→REST flap / source changes (W3). */
  balanceSource: "pub:balance:source",
} as const;

export function quoteId(exchange: ExchangeId, symbol: string): string {
  return `${exchange}:${symbol}`;
}

/** Stablecoins treated as ~1 USDT (peg). */
export const STABLE_ASSETS = new Set([
  "USDT",
  "USDC",
  "BUSD",
  "FDUSD",
  "DAI",
  "TUSD",
]);

/**
 * Convert asset amount → USDT using live mid rate map.
 * Single conversion path for worker / gateway / future P&L.
 */
export function toUsdt(
  asset: string,
  amount: number,
  rates: Record<string, number>,
): { usdt: number; rate: number; degraded: boolean } {
  const a = asset.toUpperCase();
  if (!(amount > 0) || !Number.isFinite(amount)) {
    return { usdt: 0, rate: STABLE_ASSETS.has(a) ? 1 : 0, degraded: false };
  }
  if (STABLE_ASSETS.has(a)) {
    return { usdt: amount, rate: 1, degraded: false };
  }
  const rate = rates[a];
  if (rate != null && rate > 0) {
    return { usdt: amount * rate, rate, degraded: false };
  }
  // degraded: unknown rate → 0 value but flag
  return { usdt: 0, rate: 0, degraded: true };
}

export {
  DEFAULT_PAIR_UNIVERSE,
  PAIR_CATEGORY_BY_BASE,
  PAIR_CATEGORY_LABEL_RU,
  defaultSymbolsEnvList,
  pairCategoryOf,
  pairsInCategory,
  symbolMatchesCategory,
  type PairCategoryFilter,
  type PairCategoryId,
} from "./pairCategories.js";

export {
  DEFAULT_ROUTE_MAX_FEE_USDT,
  isWalletFresh,
  normalizeNetwork,
  pickTransferRoute,
  tokenBaseFromSymbol,
  walletKey,
  type NetworkId,
  type TransferRoute,
  type TransferRouteReason,
  type WalletAssetStatus,
  type WalletNetworkStatus,
} from "./wallet.js";

export {
  DEFAULT_ANALYTICS_CONFIG,
  EPISODE_END_REASON_RU,
  medianOf,
  type AnalyticsConfig,
  type AnalyticsExchangeId,
  type AnalyticsRunMeta,
  type EpisodeDepthPoint,
  type EpisodeEndReason,
  type EpisodeQuality,
  type SignalEpisode,
} from "./analytics.js";

export {
  DEFAULT_SMOKE_MAX_NOTIONAL_USDT,
  READINESS_AUTO_IDS,
  READINESS_CHECK_IDS,
  READINESS_CHECK_LABEL_RU,
  allManualChecksDone,
  emptyLiveReadiness,
  normalizeLiveReadiness,
  type LiveReadiness,
  type LiveReadinessCheckState,
  type ReadinessAutoProof,
  type ReadinessCheckId,
} from "./readiness.js";

export {
  EQUALIZE_EXCHANGES,
  buildEqualizePlan,
  inventorySkewPct,
  splitEqualCents,
  type EqualizeExchangeId,
  type EqualizeLeg,
  type EqualizeLegStatus,
  type EqualizePlan,
  type EqualizePlannerParams,
} from "./equalize.js";

export {
  GUIDED_PNL_BASIS_RU,
  attachGuidedPnl,
  computeGuidedPnl,
  equityLegsThresholdUsdt,
  type GuidedPnlBasis,
  type GuidedPnlContext,
  type GuidedPnlSnapshot,
} from "./guidedPnl.js";

export {
  applyBoardInventoryToNet,
  estimateBoardRebalanceFee,
  type BoardInventoryEstimate,
  type InventoryCoverage,
} from "./boardInventory.js";

export {
  pickTopPriorityIds,
  scoreClickPriority,
  type ClickPriority,
  type ClickPriorityInput,
} from "./priorityScore.js";

export {
  AUTOPILOT_IDLE_TIMEOUTS_MIN,
  AUTOPILOT_IDLE_MIN,
  AUTOPILOT_IDLE_MAX,
  AUTOPILOT_IDLE_STEP,
  metricKeyFallbacks,
  metricKeyId,
  parseAutopilotIdleTimeoutMin,
  parseAutopilotMode,
  parseAutopilotPolicy,
  percentile,
  slopeShortVsLong,
  type AutopilotIdleTimeoutMin,
  type AutopilotMetricKey,
  type AutopilotMode,
  type AutopilotPolicy,
} from "./autopilotMetrics.js";

export {
  inventorySinkScore,
  scoreAutopilotAes,
  type AesInput,
  type AesResult,
  type AesRouteStats,
} from "./autopilotAes.js";

export {
  MATCH_CONFIDENCE_RU,
  ROUND_TRIP_STATUS_RU,
  type DepositLeg,
  type FillLeg,
  type FillSide,
  type MatchConfidence,
  type OutcomeExchangeId,
  type OutcomeIngestStatus,
  type RoundTrip,
  type RoundTripOperatorTag,
  type RoundTripStatus,
  type TransferStatus,
  type WithdrawLeg,
} from "./outcomes.js";

export {
  TRUST_BAND_HINT_RU,
  TRUST_BAND_RU,
  scoreSignalTrust,
  trustStatsIndex,
  type ScoreTrustInput,
  type TrustAssetStats,
  type TrustBand,
  type TrustPairStats,
  type TrustReason,
  type TrustReasonCode,
  type TrustScore,
  type TrustStatsBundle,
} from "./trustScore.js";

export function emptyBalancesPlaceholder(
  referenceNotional: number,
  mode: "auto" | "fixed" = "fixed",
): BalancesAggregate {
  const emptyEx = (id: ExchangeId): ExchangeBalances => ({
    exchange: id,
    equity_usdt: 0,
    free_usdt: 0,
    assets: [],
    taken_at: 0,
    stale: true,
  });
  return {
    total_equity_usdt: 0,
    total_free_usdt: 0,
    reference_notional_usdt: referenceNotional,
    reference_notional_mode: mode,
    taken_at: 0,
    stale: true,
    exchanges: {
      bybit: emptyEx("bybit"),
      gate: emptyEx("gate"),
      bingx: emptyEx("bingx"),
      okx: emptyEx("okx"),
      kucoin: emptyEx("kucoin"),
      bitunix: emptyEx("bitunix"),
      coinw: emptyEx("coinw"),
      phemex: emptyEx("phemex"),
      xt: emptyEx("xt"),
      blofin: emptyEx("blofin"),
    },
  };
}

