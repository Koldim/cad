/** Read-only exchange outcome legs + round-trip model (stages 3–5). */

import type { AnalyticsExchangeId } from "./analytics.js";

export type OutcomeExchangeId = AnalyticsExchangeId;

export type FillSide = "buy" | "sell";

/** Spot fill / execution from exchange history (normalized). */
export interface FillLeg {
  id: string;
  exchange: OutcomeExchangeId;
  /** Exchange-native trade / execution id (unique per exchange). */
  exchange_trade_id: string;
  order_id: string | null;
  symbol: string;
  asset: string;
  side: FillSide;
  price: number;
  qty: number;
  quote_qty: number;
  fee: number;
  fee_asset: string | null;
  is_maker: boolean | null;
  executed_at: number;
  raw?: Record<string, unknown>;
}

export type TransferStatus =
  | "pending"
  | "confirming"
  | "success"
  | "failed"
  | "cancelled"
  | "unknown";

/** On-chain (or internal) withdrawal leg. */
export interface WithdrawLeg {
  id: string;
  exchange: OutcomeExchangeId;
  exchange_withdraw_id: string;
  asset: string;
  amount: number;
  fee: number | null;
  fee_asset: string | null;
  chain: string | null;
  txid: string | null;
  to_address: string | null;
  status: TransferStatus;
  created_at: number;
  updated_at: number | null;
  raw?: Record<string, unknown>;
}

/** On-chain deposit leg. */
export interface DepositLeg {
  id: string;
  exchange: OutcomeExchangeId;
  exchange_deposit_id: string;
  asset: string;
  amount: number;
  fee: number | null;
  fee_asset: string | null;
  chain: string | null;
  txid: string | null;
  to_address: string | null;
  status: TransferStatus;
  created_at: number;
  updated_at: number | null;
  raw?: Record<string, unknown>;
}

/** Stage 4 matcher statuses. */
export type RoundTripStatus =
  | "completed"
  | "in_transit"
  | "partial"
  | "abandoned"
  | "unmatched";

export type MatchConfidence = "high" | "medium" | "low";

/** Rare operator override in Analysis (stage 5) — not a full journal. */
export type RoundTripOperatorTag =
  | "not_ours"
  | "partial"
  | "reject_match"
  | null;

/**
 * Reconstructed arb circle (stage 4+).
 * Stage 3 only prepares the table / types — matcher fills rows later.
 */
export interface RoundTrip {
  id: string;
  status: RoundTripStatus;
  confidence: MatchConfidence;
  asset: string;
  buy_exchange: OutcomeExchangeId;
  sell_exchange: OutcomeExchangeId;
  network: string | null;
  buy_fill_ids: string[];
  sell_fill_ids: string[];
  withdraw_id: string | null;
  deposit_id: string | null;
  episode_id: string | null;
  usdt_spent: number | null;
  usdt_received: number | null;
  fees_usdt: number | null;
  pnl_usdt: number | null;
  fact_net_pct: number | null;
  started_at: number;
  completed_at: number | null;
  transit_ms: number | null;
  operator_tag: RoundTripOperatorTag;
  match_meta: Record<string, unknown>;
}

export interface OutcomeIngestStatus {
  exchange: OutcomeExchangeId;
  kind: "fills" | "withdrawals" | "deposits";
  last_success_at: number | null;
  last_error: string | null;
  rows_seen: number;
}

export const ROUND_TRIP_STATUS_RU: Record<RoundTripStatus, string> = {
  completed: "завершён",
  in_transit: "в пути",
  partial: "частичный",
  abandoned: "брошен",
  unmatched: "не склеен",
};

export const MATCH_CONFIDENCE_RU: Record<MatchConfidence, string> = {
  high: "высокая (txid)",
  medium: "средняя (amount+chain+time)",
  low: "низкая (time+asset)",
};
