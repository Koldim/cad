/** Observational signal analytics (episodes above threshold). */

/** Avoid circular import with index.ts — mirror ExchangeId. */
export type AnalyticsExchangeId =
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

import type { NetworkId } from "./wallet.js";

export type EpisodeEndReason =
  | "below_threshold"
  | "wallet_closed"
  | "no_route"
  | "left_feed"
  | "shutdown"
  | "threshold_changed"
  /** Net too large for liquid spot after fees — likely stale/poisoned feed. */
  | "implausible_net";

/** Trust / summary default = clean; quarantine is opt-in in Analysis. */
export type EpisodeQuality = "clean" | "quarantine";

export interface AnalyticsRunMeta {
  run_id: string;
  min_net_pct: number;
  notional_usdt: number;
  started_at: number;
  config_fingerprint: string;
}

export interface EpisodeDepthPoint {
  notional_usdt: number;
  net_pct: number;
  thin: boolean;
  sampled_at: number;
}

export interface SignalEpisode {
  id: string;
  spread_id: string;
  symbol: string;
  asset: string;
  buy_exchange: AnalyticsExchangeId;
  sell_exchange: AnalyticsExchangeId;
  network: NetworkId | string | null;
  network_label: string | null;
  threshold_pct: number;
  started_at: number;
  ended_at: number | null;
  duration_ms: number;
  peak_net_pct: number;
  median_net_pct: number | null;
  final_net_pct: number | null;
  executable: boolean;
  route_ok: boolean;
  fee_known: boolean;
  withdraw_fee_usdt: number | null;
  depth: EpisodeDepthPoint[];
  end_reason: EpisodeEndReason | null;
  quality: EpisodeQuality;
  run: AnalyticsRunMeta;
}

export interface AnalyticsConfig {
  min_net_pct: number;
  notional_usdt: number;
  /** Notionals used for periodic depth snapshots on open episodes. */
  depth_notionals: number[];
  /**
   * Reject / close episodes whose enriched net exceeds this (%).
   * Guards against frozen books vs live venues.
   */
  max_plausible_net_pct: number;
}

export const DEFAULT_ANALYTICS_CONFIG: AnalyticsConfig = {
  min_net_pct: 0.6,
  notional_usdt: 5000,
  depth_notionals: [100, 500, 2000, 5000, 10_000],
  max_plausible_net_pct: 1.5,
};

export const EPISODE_END_REASON_RU: Record<EpisodeEndReason, string> = {
  below_threshold: "упал ниже порога",
  wallet_closed: "закрыт ввод/вывод",
  no_route: "нет маршрута",
  left_feed: "исчез из фида",
  shutdown: "остановка сервиса",
  threshold_changed: "смена порога сбора",
  implausible_net: "неправдоподобный net (фид)",
};

export function medianOf(sortedOrNot: number[]): number | null {
  if (!sortedOrNot.length) return null;
  const a = [...sortedOrNot].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  if (a.length % 2 === 1) return a[mid]!;
  return (a[mid - 1]! + a[mid]!) / 2;
}
