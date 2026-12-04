import {
  scoreSignalTrust,
  tokenBaseFromSymbol,
  type SpreadRow,
  type TrustScore,
  type TrustStatsBundle,
} from "@cad/shared";
import type { ThresholdEpisode } from "./thresholdEpisode";

export function trustForSpread(
  spread: SpreadRow,
  episode: ThresholdEpisode | undefined,
  stats: TrustStatsBundle | null | undefined,
): TrustScore {
  return scoreSignalTrust({
    markers: spread.markers,
    thin: spread.thin,
    stale: spread.stale,
    net_pct: spread.net_pct,
    age_band: episode?.band ?? null,
    asset: tokenBaseFromSymbol(spread.symbol),
    buy_exchange: spread.buy_exchange,
    sell_exchange: spread.sell_exchange,
    stats,
  });
}
