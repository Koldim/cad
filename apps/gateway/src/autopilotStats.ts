/**
 * AP1: rolling transfer / episode / completion metrics for AES.
 */
import {
  percentile,
  slopeShortVsLong,
  type AesRouteStats,
  type ExchangeId,
} from "@cad/shared";
import type pg from "pg";

export type TransferLatencyRow = {
  network: string;
  buy_exchange: string;
  sell_exchange: string;
  asset: string;
  latency_ms: number;
  started_at_ms: number;
};

function num(v: unknown, d = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/** Load wd→credit latencies from guided live trades. */
export async function loadTransferLatencies(
  db: pg.Pool,
  sinceMs: number,
): Promise<TransferLatencyRow[]> {
  const { rows } = await db.query<{
    buy_exchange: string;
    sell_exchange: string;
    symbol: string;
    network: string | null;
    withdraw_network: string | null;
    started_at: Date;
    ended_at: Date | null;
    legs_json: {
      asset_withdraw?: { sent_at?: number; asset?: string };
      deposit_watch?: { started_at?: number; credited_at?: number };
    } | null;
  }>(
    `SELECT buy_exchange, sell_exchange, symbol, network, withdraw_network,
            started_at, ended_at, legs_json
     FROM executed_trades
     WHERE mode = 'live'
       AND kind = 'guided'
       AND asset_withdraw_id IS NOT NULL
       AND started_at >= to_timestamp($1 / 1000.0)
       AND legs_json ? 'deposit_watch'`,
    [sinceMs],
  );

  const out: TransferLatencyRow[] = [];
  for (const r of rows) {
    const watch = r.legs_json?.deposit_watch;
    const sent =
      r.legs_json?.asset_withdraw?.sent_at ?? watch?.started_at ?? null;
    if (sent == null || !Number.isFinite(sent)) continue;
    const credited =
      watch?.credited_at ??
      (r.ended_at ? r.ended_at.getTime() : null);
    if (credited == null || !Number.isFinite(credited)) continue;
    const latency = credited - sent;
    if (!(latency > 5_000) || latency > 6 * 3_600_000) continue;
    const asset =
      r.legs_json?.asset_withdraw?.asset ??
      r.symbol.split("/")[0]?.toUpperCase() ??
      "";
    const network = (
      r.withdraw_network ??
      r.network ??
      ""
    ).toLowerCase();
    if (!asset || !network) continue;
    out.push({
      network,
      buy_exchange: r.buy_exchange,
      sell_exchange: r.sell_exchange,
      asset,
      latency_ms: latency,
      started_at_ms: sent,
    });
  }
  return out;
}

type EpisodeAgg = {
  asset: string;
  buy: string;
  sell: string;
  durations: number[];
  executable_n: number;
  n: number;
};

async function loadEpisodeDurations(
  db: pg.Pool,
  sinceMs: number,
): Promise<EpisodeAgg[]> {
  const { rows } = await db.query<{
    asset: string;
    buy_exchange: string;
    sell_exchange: string;
    duration_ms: string;
    executable: boolean;
  }>(
    `SELECT asset, buy_exchange, sell_exchange, duration_ms::text, executable
     FROM signal_episodes
     WHERE ended_at IS NOT NULL
       AND quality = 'clean'
       AND duration_ms IS NOT NULL
       AND started_at >= to_timestamp($1 / 1000.0)`,
    [sinceMs],
  );
  const map = new Map<string, EpisodeAgg>();
  for (const r of rows) {
    const k = `${r.asset}|${r.buy_exchange}|${r.sell_exchange}`;
    let g = map.get(k);
    if (!g) {
      g = {
        asset: r.asset,
        buy: r.buy_exchange,
        sell: r.sell_exchange,
        durations: [],
        executable_n: 0,
        n: 0,
      };
      map.set(k, g);
    }
    g.durations.push(num(r.duration_ms));
    g.n += 1;
    if (r.executable) g.executable_n += 1;
  }
  return [...map.values()];
}

async function loadRoundOutcomes(
  db: pg.Pool,
  sinceMs: number,
): Promise<
  Map<
    string,
    { n: number; completed: number; burn: number; started: number }
  >
> {
  const { rows } = await db.query<{
    buy_exchange: string;
    sell_exchange: string;
    symbol: string;
    status: string;
    realized_pnl_usdt: string | null;
  }>(
    `SELECT buy_exchange, sell_exchange, symbol, status, realized_pnl_usdt::text
     FROM executed_trades
     WHERE mode = 'live'
       AND kind = 'guided'
       AND started_at >= to_timestamp($1 / 1000.0)`,
    [sinceMs],
  );
  const map = new Map<
    string,
    { n: number; completed: number; burn: number; started: number }
  >();
  for (const r of rows) {
    const asset = r.symbol.split("/")[0]?.toUpperCase() ?? "";
    const k = `${asset}|${r.buy_exchange}|${r.sell_exchange}`;
    let g = map.get(k);
    if (!g) {
      g = { n: 0, completed: 0, burn: 0, started: 0 };
      map.set(k, g);
    }
    g.started += 1;
    g.n += 1;
    if (r.status === "completed") g.completed += 1;
    const pnl = num(r.realized_pnl_usdt, 0);
    if (pnl < 0) g.burn += 1;
  }
  return map;
}

function p50(vals: number[]): number | null {
  if (!vals.length) return null;
  const s = [...vals].sort((a, b) => a - b);
  return percentile(s, 0.5);
}

export type AutopilotStatsBundle = {
  as_of: number;
  lookback_short_ms: number;
  lookback_long_ms: number;
  min_samples: number;
  transfer_by_network: Array<{
    network: string;
    n: number;
    p50_ms: number | null;
    p90_ms: number | null;
  }>;
  resolve(params: {
    asset: string;
    buy: ExchangeId | string;
    sell: ExchangeId | string;
    network: string | null | undefined;
  }): AesRouteStats;
};

export async function loadAutopilotStatsBundle(
  db: pg.Pool,
  opts: {
    lookbackShortMs: number;
    lookbackLongMs: number;
    minSamples: number;
  },
): Promise<AutopilotStatsBundle> {
  const now = Date.now();
  const shortSince = now - opts.lookbackShortMs;
  const longSince = now - opts.lookbackLongMs;

  const [xferLong, xferShort, epLong, epShort, roundsLong] = await Promise.all([
    loadTransferLatencies(db, longSince),
    loadTransferLatencies(db, shortSince),
    loadEpisodeDurations(db, longSince),
    loadEpisodeDurations(db, shortSince),
    loadRoundOutcomes(db, longSince),
  ]);

  const byNet = new Map<string, number[]>();
  for (const r of xferLong) {
    const arr = byNet.get(r.network) ?? [];
    arr.push(r.latency_ms);
    byNet.set(r.network, arr);
  }

  const transfer_by_network = [...byNet.entries()].map(([network, vals]) => {
    const s = [...vals].sort((a, b) => a - b);
    return {
      network,
      n: s.length,
      p50_ms: percentile(s, 0.5),
      p90_ms: percentile(s, 0.9),
    };
  });

  function transferFor(
    network: string | null | undefined,
    buy: string,
    sell: string,
    asset: string,
  ): { p50: number | null; n: number } {
    const net = (network ?? "").toLowerCase();
    const exact = xferLong.filter(
      (r) =>
        r.network === net &&
        r.buy_exchange === buy &&
        r.sell_exchange === sell &&
        r.asset === asset,
    );
    if (exact.length >= opts.minSamples) {
      return { p50: p50(exact.map((x) => x.latency_ms)), n: exact.length };
    }
    const byRoute = xferLong.filter(
      (r) =>
        r.network === net &&
        r.buy_exchange === buy &&
        r.sell_exchange === sell,
    );
    if (byRoute.length >= opts.minSamples) {
      return { p50: p50(byRoute.map((x) => x.latency_ms)), n: byRoute.length };
    }
    const byN = xferLong.filter((r) => r.network === net);
    return { p50: p50(byN.map((x) => x.latency_ms)), n: byN.length };
  }

  function episodeP50(
    list: EpisodeAgg[],
    asset: string,
    buy: string,
    sell: string,
  ): number | null {
    const hit = list.find(
      (e) => e.asset === asset && e.buy === buy && e.sell === sell,
    );
    if (hit && hit.durations.length) return p50(hit.durations);
    const byPair = list.filter((e) => e.buy === buy && e.sell === sell);
    const merged = byPair.flatMap((e) => e.durations);
    return p50(merged);
  }

  function flashRate(
    list: EpisodeAgg[],
    asset: string,
    buy: string,
    sell: string,
    transferP50: number | null,
  ): number | null {
    if (transferP50 == null || !(transferP50 > 0)) return null;
    const hit = list.find(
      (e) => e.asset === asset && e.buy === buy && e.sell === sell,
    );
    if (!hit || !hit.durations.length) return null;
    const flash = hit.durations.filter((d) => d < transferP50 * 0.75).length;
    return flash / hit.durations.length;
  }

  return {
    as_of: now,
    lookback_short_ms: opts.lookbackShortMs,
    lookback_long_ms: opts.lookbackLongMs,
    min_samples: opts.minSamples,
    transfer_by_network,
    resolve(params) {
      const asset = params.asset.toUpperCase();
      const buy = String(params.buy);
      const sell = String(params.sell);
      const xfer = transferFor(params.network, buy, sell, asset);
      const epL = episodeP50(epLong, asset, buy, sell);
      const epS = episodeP50(epShort, asset, buy, sell);
      const xferShortVals = xferShort
        .filter((r) => r.network === (params.network ?? "").toLowerCase())
        .map((r) => r.latency_ms);
      const trend = slopeShortVsLong(
        epS ?? p50(xferShortVals),
        epL ?? xfer.p50,
      );
      const rk = roundsLong.get(`${asset}|${buy}|${sell}`);
      const completion =
        rk && rk.started > 0 ? rk.completed / rk.started : null;
      const burn = rk && rk.started > 0 ? rk.burn / rk.started : null;
      return {
        episode_p50_ms: epL,
        transfer_p50_ms: xfer.p50,
        transfer_n: xfer.n,
        completion_rate: completion,
        burn_rate: burn,
        flash_rate: flashRate(epLong, asset, buy, sell, xfer.p50),
        trend_slope: trend,
        few_samples: xfer.n < opts.minSamples,
      };
    },
  };
}
