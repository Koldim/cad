import type { TrustStatsBundle } from "@cad/shared";
import type pg from "pg";

const LOOKBACK_MS = 7 * 86_400_000;
const CACHE_TTL_MS = 60_000;

let cache: { at: number; data: TrustStatsBundle } | null = null;

/** Aggregates for rule-based trust scoring (stage 6). */
export async function loadTrustStats(db: pg.Pool): Promise<TrustStatsBundle> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.data;

  const since = now - LOOKBACK_MS;

  const { rows: assets } = await db.query<{
    asset: string;
    episode_count: string;
    executable_pct: string;
    avg_duration_ms: string;
  }>(
    `SELECT asset,
            count(*)::text AS episode_count,
            (100.0 * avg(CASE WHEN executable THEN 1.0 ELSE 0.0 END))::text AS executable_pct,
            coalesce(avg(duration_ms), 0)::text AS avg_duration_ms
     FROM signal_episodes
     WHERE ended_at IS NOT NULL
       AND quality = 'clean'
       AND started_at >= to_timestamp($1 / 1000.0)
     GROUP BY asset`,
    [since],
  );

  const { rows: rounds } = await db.query<{
    asset: string;
    round_count: string;
    completed: string;
  }>(
    `SELECT asset,
            count(*)::text AS round_count,
            count(*) FILTER (WHERE status = 'completed')::text AS completed
     FROM round_trips
     WHERE started_at >= to_timestamp($1 / 1000.0)
       AND coalesce(operator_tag, '') NOT IN ('not_ours', 'reject_match')
     GROUP BY asset`,
    [since],
  );

  const roundByAsset = new Map(
    rounds.map((r) => [
      r.asset.toUpperCase(),
      {
        round_count: Number(r.round_count),
        completed: Number(r.completed),
      },
    ]),
  );

  const { rows: pairs } = await db.query<{
    buy_exchange: string;
    sell_exchange: string;
    episode_count: string;
    executable_pct: string;
  }>(
    `SELECT buy_exchange, sell_exchange,
            count(*)::text AS episode_count,
            (100.0 * avg(CASE WHEN executable THEN 1.0 ELSE 0.0 END))::text AS executable_pct
     FROM signal_episodes
     WHERE ended_at IS NOT NULL
       AND quality = 'clean'
       AND started_at >= to_timestamp($1 / 1000.0)
     GROUP BY buy_exchange, sell_exchange`,
    [since],
  );

  const data: TrustStatsBundle = {
    lookback_ms: LOOKBACK_MS,
    as_of: now,
    assets: assets.map((a) => {
      const r = roundByAsset.get(a.asset.toUpperCase());
      const round_count = r?.round_count ?? 0;
      const completed = r?.completed ?? 0;
      return {
        asset: a.asset,
        episode_count: Number(a.episode_count),
        executable_pct: Number(a.executable_pct),
        avg_duration_ms: Number(a.avg_duration_ms),
        completion_rate: round_count > 0 ? completed / round_count : null,
        round_count,
      };
    }),
    pairs: pairs.map((p) => ({
      buy_exchange: p.buy_exchange,
      sell_exchange: p.sell_exchange,
      episode_count: Number(p.episode_count),
      executable_pct: Number(p.executable_pct),
    })),
  };

  cache = { at: now, data };
  return data;
}
