import {
  DEFAULT_ANALYTICS_CONFIG,
  medianOf,
  type AnalyticsConfig,
  type AnalyticsRunMeta,
  type EpisodeDepthPoint,
  type EpisodeEndReason,
  type EpisodeQuality,
  type ExchangeId,
  type SignalEpisode,
} from "@cad/shared";
import type pg from "pg";

export type EpisodeRow = {
  id: string;
  spread_id: string;
  symbol: string;
  asset: string;
  buy_exchange: string;
  sell_exchange: string;
  network: string | null;
  network_label: string | null;
  threshold_pct: string | number;
  started_at: Date;
  ended_at: Date | null;
  duration_ms: string | number;
  peak_net_pct: string | number;
  median_net_pct: string | number | null;
  final_net_pct: string | number | null;
  executable: boolean;
  route_ok: boolean;
  fee_known: boolean;
  withdraw_fee_usdt: string | number | null;
  depth_json: EpisodeDepthPoint[] | string;
  end_reason: EpisodeEndReason | null;
  quality?: EpisodeQuality | null;
  run_id: string;
  run_meta_json: AnalyticsRunMeta | Record<string, unknown> | string;
  net_samples_json: number[] | string;
};

function num(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseJson<T>(v: T | string, fallback: T): T {
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return (v as T) ?? fallback;
}

export function rowToEpisode(row: EpisodeRow): SignalEpisode {
  const runMeta = parseJson<AnalyticsRunMeta>(
    row.run_meta_json as AnalyticsRunMeta | string,
    {
      run_id: row.run_id,
      min_net_pct: Number(row.threshold_pct),
      notional_usdt: DEFAULT_ANALYTICS_CONFIG.notional_usdt,
      started_at: row.started_at.getTime(),
      config_fingerprint: "",
    },
  );
  return {
    id: row.id,
    spread_id: row.spread_id,
    symbol: row.symbol,
    asset: row.asset,
    buy_exchange: row.buy_exchange as ExchangeId,
    sell_exchange: row.sell_exchange as ExchangeId,
    network: row.network,
    network_label: row.network_label,
    threshold_pct: num(row.threshold_pct) ?? 0,
    started_at: row.started_at.getTime(),
    ended_at: row.ended_at ? row.ended_at.getTime() : null,
    duration_ms: num(row.duration_ms) ?? 0,
    peak_net_pct: num(row.peak_net_pct) ?? 0,
    median_net_pct: num(row.median_net_pct),
    final_net_pct: num(row.final_net_pct),
    executable: !!row.executable,
    route_ok: !!row.route_ok,
    fee_known: !!row.fee_known,
    withdraw_fee_usdt: num(row.withdraw_fee_usdt),
    depth: parseJson<EpisodeDepthPoint[]>(row.depth_json, []),
    end_reason: row.end_reason,
    quality: row.quality === "quarantine" ? "quarantine" : "clean",
    run: { ...runMeta, run_id: row.run_id },
  };
}

export async function loadAnalyticsConfig(db: pg.Pool): Promise<AnalyticsConfig> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings
     WHERE key IN (
       'analytics_min_net_pct',
       'analytics_notional_usdt',
       'analytics_max_plausible_net_pct'
     )`,
  );
  let min = DEFAULT_ANALYTICS_CONFIG.min_net_pct;
  let notional = DEFAULT_ANALYTICS_CONFIG.notional_usdt;
  let maxPlausible = DEFAULT_ANALYTICS_CONFIG.max_plausible_net_pct;
  for (const r of rows) {
    if (r.key === "analytics_min_net_pct") {
      const n = Number(r.value_json);
      if (Number.isFinite(n) && n >= 0) min = n;
    }
    if (r.key === "analytics_notional_usdt") {
      const n = Number(r.value_json);
      if (Number.isFinite(n) && n > 0) notional = n;
    }
    if (r.key === "analytics_max_plausible_net_pct") {
      const n = Number(r.value_json);
      if (Number.isFinite(n) && n > 0) maxPlausible = n;
    }
  }
  return {
    min_net_pct: min,
    notional_usdt: notional,
    depth_notionals: [...DEFAULT_ANALYTICS_CONFIG.depth_notionals],
    max_plausible_net_pct: maxPlausible,
  };
}

export async function saveAnalyticsConfig(
  db: pg.Pool,
  cfg: { min_net_pct: number; notional_usdt: number },
  userId: string | null,
): Promise<void> {
  await db.query(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
     VALUES ('analytics_min_net_pct', $1::jsonb, $2, now())
     ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
    [JSON.stringify(cfg.min_net_pct), userId],
  );
  await db.query(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
     VALUES ('analytics_notional_usdt', $1::jsonb, $2, now())
     ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
    [JSON.stringify(cfg.notional_usdt), userId],
  );
}

export async function closeOrphanOpenEpisodes(db: pg.Pool): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE signal_episodes
     SET ended_at = now(),
         end_reason = COALESCE(end_reason, 'shutdown'),
         duration_ms = GREATEST(
           0,
           (EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::bigint
         ),
         updated_at = now()
     WHERE ended_at IS NULL`,
  );
  return rowCount ?? 0;
}

export type InsertOpenEpisode = {
  spread_id: string;
  symbol: string;
  asset: string;
  buy_exchange: ExchangeId;
  sell_exchange: ExchangeId;
  network: string | null;
  network_label: string | null;
  threshold_pct: number;
  started_at: number;
  peak_net_pct: number;
  executable: boolean;
  route_ok: boolean;
  fee_known: boolean;
  withdraw_fee_usdt: number | null;
  run: AnalyticsRunMeta;
  sample: number;
};

export async function insertOpenEpisode(
  db: pg.Pool,
  ep: InsertOpenEpisode,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO signal_episodes (
       spread_id, symbol, asset, buy_exchange, sell_exchange,
       network, network_label, threshold_pct, started_at, ended_at,
       duration_ms, peak_net_pct, median_net_pct, final_net_pct,
       executable, route_ok, fee_known, withdraw_fee_usdt,
       depth_json, end_reason, run_id, run_meta_json, net_samples_json
     ) VALUES (
       $1,$2,$3,$4,$5,
       $6,$7,$8, to_timestamp($9/1000.0), NULL,
       0,$10,$10,NULL,
       $11,$12,$13,$14,
       '[]'::jsonb, NULL, $15, $16::jsonb, $17::jsonb
     ) RETURNING id`,
    [
      ep.spread_id,
      ep.symbol,
      ep.asset,
      ep.buy_exchange,
      ep.sell_exchange,
      ep.network,
      ep.network_label,
      ep.threshold_pct,
      ep.started_at,
      ep.peak_net_pct,
      ep.executable,
      ep.route_ok,
      ep.fee_known,
      ep.withdraw_fee_usdt,
      ep.run.run_id,
      JSON.stringify(ep.run),
      JSON.stringify([ep.sample]),
    ],
  );
  return rows[0]!.id;
}

export async function updateOpenEpisode(
  db: pg.Pool,
  id: string,
  patch: {
    peak_net_pct: number;
    samples: number[];
    executable: boolean;
    route_ok: boolean;
    fee_known: boolean;
    withdraw_fee_usdt: number | null;
    network: string | null;
    network_label: string | null;
    depth: EpisodeDepthPoint[];
    duration_ms: number;
  },
): Promise<void> {
  await db.query(
    `UPDATE signal_episodes SET
       peak_net_pct = $2,
       median_net_pct = $3,
       executable = $4,
       route_ok = $5,
       fee_known = $6,
       withdraw_fee_usdt = $7,
       network = $8,
       network_label = $9,
       depth_json = $10::jsonb,
       net_samples_json = $11::jsonb,
       duration_ms = $12,
       updated_at = now()
     WHERE id = $1 AND ended_at IS NULL`,
    [
      id,
      patch.peak_net_pct,
      medianOf(patch.samples),
      patch.executable,
      patch.route_ok,
      patch.fee_known,
      patch.withdraw_fee_usdt,
      patch.network,
      patch.network_label,
      JSON.stringify(patch.depth),
      JSON.stringify(patch.samples),
      patch.duration_ms,
    ],
  );
}

export async function closeEpisode(
  db: pg.Pool,
  id: string,
  patch: {
    ended_at: number;
    duration_ms: number;
    peak_net_pct: number;
    samples: number[];
    final_net_pct: number;
    executable: boolean;
    route_ok: boolean;
    fee_known: boolean;
    withdraw_fee_usdt: number | null;
    network: string | null;
    network_label: string | null;
    depth: EpisodeDepthPoint[];
    end_reason: EpisodeEndReason;
  },
): Promise<void> {
  await db.query(
    `UPDATE signal_episodes SET
       ended_at = to_timestamp($2/1000.0),
       duration_ms = $3,
       peak_net_pct = $4,
       median_net_pct = $5,
       final_net_pct = $6,
       executable = $7,
       route_ok = $8,
       fee_known = $9,
       withdraw_fee_usdt = $10,
       network = $11,
       network_label = $12,
       depth_json = $13::jsonb,
       net_samples_json = $14::jsonb,
       end_reason = $15,
       quality = $16,
       updated_at = now()
     WHERE id = $1 AND ended_at IS NULL`,
    [
      id,
      patch.ended_at,
      patch.duration_ms,
      patch.peak_net_pct,
      medianOf(patch.samples),
      patch.final_net_pct,
      patch.executable,
      patch.route_ok,
      patch.fee_known,
      patch.withdraw_fee_usdt,
      patch.network,
      patch.network_label,
      JSON.stringify(patch.depth),
      JSON.stringify(patch.samples),
      patch.end_reason,
      patch.end_reason === "implausible_net" ? "quarantine" : "clean",
    ],
  );
}

export type EpisodeQuery = {
  fromMs?: number;
  toMs?: number;
  minNet?: number;
  buy?: ExchangeId;
  sell?: ExchangeId;
  executableOnly?: boolean;
  /** Default clean. Pass "all" to include quarantine. */
  quality?: EpisodeQuality | "all";
  limit?: number;
  offset?: number;
};

function applyQualityFilter(
  _where: string[],
  _params: unknown[],
  add: (sql: string, v: unknown) => void,
  q: EpisodeQuery,
): void {
  const quality = q.quality ?? "clean";
  if (quality === "all") return;
  add("quality = ?", quality);
}

export async function listEpisodes(
  db: pg.Pool,
  q: EpisodeQuery,
): Promise<{ episodes: SignalEpisode[]; total: number }> {
  const where: string[] = ["ended_at IS NOT NULL"];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace("?", `$${params.length}`));
  };

  if (q.fromMs != null) add("started_at >= to_timestamp(?/1000.0)", q.fromMs);
  if (q.toMs != null) add("started_at <= to_timestamp(?/1000.0)", q.toMs);
  if (q.minNet != null) add("threshold_pct >= ?", q.minNet);
  if (q.buy) add("buy_exchange = ?", q.buy);
  if (q.sell) add("sell_exchange = ?", q.sell);
  if (q.executableOnly) where.push("executable = true");
  applyQualityFilter(where, params, add, q);

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const offset = Math.max(q.offset ?? 0, 0);

  const countRes = await db.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM signal_episodes ${whereSql}`,
    params,
  );
  const total = Number(countRes.rows[0]?.c ?? 0);

  params.push(limit);
  const limIdx = params.length;
  params.push(offset);
  const offIdx = params.length;

  const { rows } = await db.query<EpisodeRow>(
    `SELECT * FROM signal_episodes ${whereSql}
     ORDER BY started_at DESC
     LIMIT $${limIdx} OFFSET $${offIdx}`,
    params,
  );

  return { episodes: rows.map(rowToEpisode), total };
}

export type AnalyticsSummary = {
  episode_count: number;
  executable_count: number;
  executable_pct: number;
  avg_duration_ms: number;
  median_duration_ms: number | null;
  avg_peak_net_pct: number | null;
  duration_buckets: { key: string; label: string; count: number }[];
  top_assets: { asset: string; count: number; avg_peak: number; executable_pct: number }[];
  top_pairs: {
    buy_exchange: string;
    sell_exchange: string;
    count: number;
    avg_peak: number;
    executable_pct: number;
  }[];
  depth: {
    notional_usdt: number;
    samples: number;
    avg_net_pct: number | null;
    thin_pct: number;
  }[];
  end_reasons: { reason: string; count: number }[];
};

export async function summarizeEpisodes(
  db: pg.Pool,
  q: EpisodeQuery,
): Promise<AnalyticsSummary> {
  const where: string[] = ["ended_at IS NOT NULL"];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (q.fromMs != null) add("started_at >= to_timestamp(?/1000.0)", q.fromMs);
  if (q.toMs != null) add("started_at <= to_timestamp(?/1000.0)", q.toMs);
  if (q.minNet != null) add("threshold_pct >= ?", q.minNet);
  if (q.buy) add("buy_exchange = ?", q.buy);
  if (q.sell) add("sell_exchange = ?", q.sell);
  if (q.executableOnly) where.push("executable = true");
  applyQualityFilter(where, params, add, q);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const base = await db.query<{
    episode_count: string;
    executable_count: string;
    avg_duration_ms: string | null;
    avg_peak_net_pct: string | null;
  }>(
    `SELECT
       count(*)::text AS episode_count,
       count(*) FILTER (WHERE executable)::text AS executable_count,
       avg(duration_ms)::text AS avg_duration_ms,
       avg(peak_net_pct)::text AS avg_peak_net_pct
     FROM signal_episodes ${whereSql}`,
    params,
  );

  const durations = await db.query<{ duration_ms: string }>(
    `SELECT duration_ms::text FROM signal_episodes ${whereSql}`,
    params,
  );
  const durNums = durations.rows
    .map((r) => Number(r.duration_ms))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  const median_duration_ms = medianOf(durNums);

  const bucketsDef = [
    { key: "lt1", label: "< 1 мин", min: 0, max: 60_000 },
    { key: "1_5", label: "1–5 мин", min: 60_000, max: 300_000 },
    { key: "5_15", label: "5–15 мин", min: 300_000, max: 900_000 },
    { key: "15_60", label: "15–60 мин", min: 900_000, max: 3_600_000 },
    { key: "gt60", label: "> 60 мин", min: 3_600_000, max: Infinity },
  ];
  const duration_buckets = bucketsDef.map((b) => ({
    key: b.key,
    label: b.label,
    count: durNums.filter((d) => d >= b.min && d < b.max).length,
  }));

  const assets = await db.query<{
    asset: string;
    count: string;
    avg_peak: string;
    executable_count: string;
  }>(
    `SELECT asset,
            count(*)::text AS count,
            avg(peak_net_pct)::text AS avg_peak,
            count(*) FILTER (WHERE executable)::text AS executable_count
     FROM signal_episodes ${whereSql}
     GROUP BY asset
     ORDER BY count(*) DESC
     LIMIT 15`,
    params,
  );

  const pairs = await db.query<{
    buy_exchange: string;
    sell_exchange: string;
    count: string;
    avg_peak: string;
    executable_count: string;
  }>(
    `SELECT buy_exchange, sell_exchange,
            count(*)::text AS count,
            avg(peak_net_pct)::text AS avg_peak,
            count(*) FILTER (WHERE executable)::text AS executable_count
     FROM signal_episodes ${whereSql}
     GROUP BY buy_exchange, sell_exchange
     ORDER BY count(*) DESC
     LIMIT 12`,
    params,
  );

  const reasons = await db.query<{ reason: string; count: string }>(
    `SELECT COALESCE(end_reason, 'unknown') AS reason, count(*)::text AS count
     FROM signal_episodes ${whereSql}
     GROUP BY 1
     ORDER BY count(*) DESC`,
    params,
  );

  const depthRows = await db.query<{ depth_json: EpisodeDepthPoint[] | string }>(
    `SELECT depth_json FROM signal_episodes ${whereSql}`,
    params,
  );
  const depthAcc = new Map<
    number,
    { sum: number; n: number; thin: number }
  >();
  for (const r of depthRows.rows) {
    const points = parseJson<EpisodeDepthPoint[]>(r.depth_json, []);
    for (const p of points) {
      if (!p || !Number.isFinite(p.notional_usdt)) continue;
      const acc = depthAcc.get(p.notional_usdt) ?? { sum: 0, n: 0, thin: 0 };
      if (Number.isFinite(p.net_pct)) {
        acc.sum += p.net_pct;
        acc.n += 1;
      }
      if (p.thin) acc.thin += 1;
      depthAcc.set(p.notional_usdt, acc);
    }
  }

  const episode_count = Number(base.rows[0]?.episode_count ?? 0);
  const executable_count = Number(base.rows[0]?.executable_count ?? 0);

  return {
    episode_count,
    executable_count,
    executable_pct: episode_count ? (executable_count / episode_count) * 100 : 0,
    avg_duration_ms: Number(base.rows[0]?.avg_duration_ms ?? 0) || 0,
    median_duration_ms,
    avg_peak_net_pct: num(base.rows[0]?.avg_peak_net_pct ?? null),
    duration_buckets,
    top_assets: assets.rows.map((r) => {
      const c = Number(r.count);
      const ex = Number(r.executable_count);
      return {
        asset: r.asset,
        count: c,
        avg_peak: Number(r.avg_peak) || 0,
        executable_pct: c ? (ex / c) * 100 : 0,
      };
    }),
    top_pairs: pairs.rows.map((r) => {
      const c = Number(r.count);
      const ex = Number(r.executable_count);
      return {
        buy_exchange: r.buy_exchange,
        sell_exchange: r.sell_exchange,
        count: c,
        avg_peak: Number(r.avg_peak) || 0,
        executable_pct: c ? (ex / c) * 100 : 0,
      };
    }),
    depth: [...depthAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([notional_usdt, acc]) => ({
        notional_usdt,
        samples: acc.n,
        avg_net_pct: acc.n ? acc.sum / acc.n : null,
        thin_pct: acc.n ? (acc.thin / acc.n) * 100 : 0,
      })),
    end_reasons: reasons.rows.map((r) => ({
      reason: r.reason,
      count: Number(r.count),
    })),
  };
}
