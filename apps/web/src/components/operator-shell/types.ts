/** Mirrors gateway autopilot/balances shapes — no logic removed when wiring live. */

export type AutopilotMode = "off" | "advise" | "armed" | "halt";
export type AutopilotPolicy = "learning" | "strict";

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

export type ExchangeHealth = "online" | "degraded" | "down" | "reconnecting";

export interface VenueBalance {
  exchange: ExchangeId;
  label: string;
  cash_usdt: number;
  equity_usdt: number;
  health: ExchangeHealth;
  /** Parser/feed RTT ms; null if unknown. */
  ping_ms?: number | null;
}

export interface AutopilotStatusView {
  mode: AutopilotMode;
  policy: AutopilotPolicy;
  armable_n: number;
  idle_timeout_min: number;
  /** Parallel rounds while Armed (1–12), same gateway setting as board. */
  max_concurrent: number;
  aes_min_score: number;
  min_net_pct: number;
  require_proven_withdraw: boolean;
  /** ms epoch when Armed started; null if not armed */
  armed_at: number | null;
  last_event: string;
  halt_reason: string | null;
  /** CHAMPION_HARDEN */
  champion_enabled?: boolean;
  size_stage?: string;
  regime_name?: string | null;
  careful_need?: number | null;
  risky_need?: number | null;
}

/** Mirrors future GET /api/autopilot/session-summary skip aggregates. */
export type SkipReasonCode =
  | "aes"
  | "proven"
  | "cooldown"
  | "cash"
  | "thin"
  | "duplicate"
  | "capacity"
  | "veto_expired";

export interface RouteSummary {
  proven: number;
  usdt_equalize: number;
  awaiting: number;
}

/** Ranked candidate row — Legs nr or AES v0.9. */
export interface BoardRow {
  id: string;
  asset: string;
  buy: ExchangeId;
  sell: ExchangeId;
  aes: number;
  net_pct: number;
  amount: number;
  /** «Можно брать» / live_ok */
  armable: boolean;
  /** Skip code for chips / aggregates */
  reason?: string;
  /**
   * Short RU why we skip — shown in red when not «просто минус».
   * Null when minus % alone is enough.
   */
  why?: string | null;
  /** Hover tip override (Legs live_need, AES score, …). */
  tip?: string | null;
}

export interface WhitelistPending {
  id: string;
  /** CEX where operator must whitelist the address */
  add_on: ExchangeId;
  /** Dest venue this deposit address belongs to */
  dest: ExchangeId;
  asset: string;
  network: string;
  address: string;
  /** Deposit MEMO/tag when chain requires it (INJ, XRP, …) */
  tag: string | null;
}

export type RoundPhase =
  | "veto"
  | "buy"
  | "withdraw"
  | "deposit"
  | "sell"
  | "equalize";

export interface ActiveRound {
  id: string;
  asset: string;
  buy: ExchangeId;
  sell: ExchangeId;
  phase: RoundPhase;
  /** USDT size when known */
  amount_usdt?: number | null;
  /** ms epoch when process/round started */
  started_at?: number | null;
}

export interface SessionStats {
  /** Completes in current Armed window (or last hour if off). */
  completes: number;
  /** Armable count right now (from runtime). */
  armable_hits: number;
  skip_top: string;
  pnl_24h: number | null;
  /** Skews / skips for session window. */
  skip_n?: number;
  skew_pct?: number | null;
  /** Positive completes 7d — Earn gate. */
  completes_positive_7d?: number;
  /** counts by reason_code */
  skip_by_reason: Partial<Record<SkipReasonCode, number>>;
}

export type SheetId =
  | "stats"
  | "board"
  | "routes"
  | "observe"
  | "settings"
  | null;
