#!/usr/bin/env node
/**
 * Retention prune for episodes and balance history.
 * Never deletes executed_trades / credentials / settings / users.
 *
 *   DRY_RUN=1 node scripts/prune-retention.mjs
 *   docker compose exec gateway node /app/scripts/prune-retention.mjs
 */
import pg from "pg";

const dry = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
const databaseUrl =
  process.env.DATABASE_URL || "postgres://cad:cad@postgres:5432/cad";

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function setting(client, key, fallback) {
  const { rows } = await client.query(
    `SELECT value_json FROM app_settings WHERE key = $1`,
    [key],
  );
  if (!rows[0]) return fallback;
  return num(rows[0].value_json, fallback);
}

async function count(client, sql, params) {
  const { rows } = await client.query(sql, params);
  return Number(rows[0]?.n) || 0;
}

async function main() {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    const quarantineDays = await setting(
      client,
      "retention_episode_quarantine_days",
      7,
    );
    const junkDays = await setting(client, "retention_episode_junk_days", 14);
    const cleanDays = await setting(client, "retention_episode_clean_days", 90);
    const snapDays = await setting(client, "retention_balance_snapshot_days", 7);
    const aggDays = await setting(
      client,
      "retention_balance_aggregate_days",
      30,
    );
    const healthDays = await setting(
      client,
      "retention_health_events_days",
      30,
    );

    console.log(
      `[prune] dry=${dry} quarantine=${quarantineDays}d junk=${junkDays}d clean=${cleanDays}d snap=${snapDays}d agg=${aggDays}d health=${healthDays}d`,
    );

    const jobs = [
      {
        name: "episodes_quarantine",
        countSql: `SELECT COUNT(*)::int AS n FROM signal_episodes
          WHERE ended_at IS NOT NULL
            AND ended_at < now() - make_interval(days => $1::int)
            AND (
              quality = 'quarantine'
              OR end_reason = 'implausible_net'
            )
            AND id NOT IN (
              SELECT episode_id FROM round_trips WHERE episode_id IS NOT NULL
            )`,
        deleteSql: `DELETE FROM signal_episodes
          WHERE ended_at IS NOT NULL
            AND ended_at < now() - make_interval(days => $1::int)
            AND (
              quality = 'quarantine'
              OR end_reason = 'implausible_net'
            )
            AND id NOT IN (
              SELECT episode_id FROM round_trips WHERE episode_id IS NOT NULL
            )`,
        params: [quarantineDays],
      },
      {
        name: "episodes_junk",
        countSql: `SELECT COUNT(*)::int AS n FROM signal_episodes
          WHERE ended_at IS NOT NULL
            AND ended_at < now() - make_interval(days => $1::int)
            AND end_reason IN (
              'below_threshold', 'left_feed',
              'no_route', 'wallet_closed'
            )
            AND COALESCE(quality, 'clean') <> 'quarantine'
            AND id NOT IN (
              SELECT episode_id FROM round_trips WHERE episode_id IS NOT NULL
            )`,
        deleteSql: `DELETE FROM signal_episodes
          WHERE ended_at IS NOT NULL
            AND ended_at < now() - make_interval(days => $1::int)
            AND end_reason IN (
              'below_threshold', 'left_feed',
              'no_route', 'wallet_closed'
            )
            AND COALESCE(quality, 'clean') <> 'quarantine'
            AND id NOT IN (
              SELECT episode_id FROM round_trips WHERE episode_id IS NOT NULL
            )`,
        params: [junkDays],
      },
      {
        name: "episodes_old_clean",
        countSql: `SELECT COUNT(*)::int AS n FROM signal_episodes
          WHERE ended_at IS NOT NULL
            AND ended_at < now() - make_interval(days => $1::int)
            AND id NOT IN (
              SELECT episode_id FROM round_trips WHERE episode_id IS NOT NULL
            )`,
        deleteSql: `DELETE FROM signal_episodes
          WHERE ended_at IS NOT NULL
            AND ended_at < now() - make_interval(days => $1::int)
            AND id NOT IN (
              SELECT episode_id FROM round_trips WHERE episode_id IS NOT NULL
            )`,
        params: [cleanDays],
      },
      {
        name: "balance_snapshots",
        countSql: `SELECT COUNT(*)::int AS n FROM balance_snapshots
          WHERE taken_at < now() - make_interval(days => $1::int)`,
        deleteSql: `DELETE FROM balance_snapshots
          WHERE taken_at < now() - make_interval(days => $1::int)`,
        params: [snapDays],
      },
      {
        name: "balance_aggregates",
        countSql: `SELECT COUNT(*)::int AS n FROM balance_aggregates
          WHERE taken_at < now() - make_interval(days => $1::int)`,
        deleteSql: `DELETE FROM balance_aggregates
          WHERE taken_at < now() - make_interval(days => $1::int)`,
        params: [aggDays],
      },
      {
        name: "exchange_health_events",
        countSql: `SELECT COUNT(*)::int AS n FROM exchange_health_events
          WHERE taken_at < now() - make_interval(days => $1::int)`,
        deleteSql: `DELETE FROM exchange_health_events
          WHERE taken_at < now() - make_interval(days => $1::int)`,
        params: [healthDays],
      },
    ];

    for (const j of jobs) {
      const n = await count(client, j.countSql, j.params);
      if (dry) {
        console.log(`[prune] would delete ${j.name}: ${n}`);
        continue;
      }
      if (n === 0) {
        console.log(`[prune] ${j.name}: 0`);
        continue;
      }
      const res = await client.query(j.deleteSql, j.params);
      console.log(`[prune] deleted ${j.name}: ${res.rowCount ?? n}`);
    }

    if (!dry) {
      await client.query("VACUUM (ANALYZE) signal_episodes");
      await client.query("VACUUM (ANALYZE) balance_snapshots");
      await client.query("VACUUM (ANALYZE) balance_aggregates");
      console.log("[prune] vacuum ok");
    }
    console.log("[prune] done");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[prune] failed", err);
  process.exit(1);
});
