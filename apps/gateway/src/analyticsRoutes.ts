import type { ExchangeId } from "@cad/shared";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { EpisodeTracker } from "./episodeTracker.js";
import {
  listEpisodes,
  loadAnalyticsConfig,
  saveAnalyticsConfig,
  summarizeEpisodes,
  type EpisodeQuery,
} from "./episodesStore.js";
import { syncRuntimeConfig } from "./admin.js";
import { summarizeOnlinePct } from "./healthEvents.js";
import { loadTrustStats } from "./trustStats.js";
import type { Redis } from "ioredis";

function parseEx(v: unknown): ExchangeId | undefined {
  if (
    v === "bybit" ||
    v === "gate" ||
    v === "bingx" ||
    v === "okx"
  )
    return v;
  return undefined;
}

function queryFilters(q: Record<string, unknown>): EpisodeQuery {
  const fromMs = q.from != null ? Number(q.from) : undefined;
  const toMs = q.to != null ? Number(q.to) : undefined;
  const minNet = q.min_net != null ? Number(q.min_net) : undefined;
  const quality: EpisodeQuery["quality"] =
    q.quality === "all" || q.quality === "quarantine" || q.quality === "clean"
      ? q.quality
      : "clean";
  return {
    fromMs: Number.isFinite(fromMs) ? fromMs : undefined,
    toMs: Number.isFinite(toMs) ? toMs : undefined,
    minNet: Number.isFinite(minNet) ? minNet : undefined,
    buy: parseEx(q.buy),
    sell: parseEx(q.sell),
    executableOnly:
      q.executable_only === "1" ||
      q.executable_only === "true" ||
      q.executable_only === true,
    quality,
    limit: q.limit != null ? Number(q.limit) : undefined,
    offset: q.offset != null ? Number(q.offset) : undefined,
  };
}

export function registerAnalyticsRoutes(
  app: FastifyInstance,
  db: pg.Pool,
  redis: Redis,
  tracker: EpisodeTracker,
): void {
  app.get("/api/analytics/config", async () => {
    const cfg = tracker.getConfig();
    const run = tracker.getRun();
    return {
      ...cfg,
      open_episodes: tracker.openCount(),
      run,
    };
  });

  app.put<{
    Body: { min_net_pct?: number; notional_usdt?: number };
  }>("/api/analytics/config", async (req, reply) => {
    const user = req.user;
    if (!user) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const cur = tracker.getConfig();
    const minRaw = req.body?.min_net_pct;
    const notionalRaw = req.body?.notional_usdt;
    const min_net_pct =
      minRaw != null && Number.isFinite(Number(minRaw))
        ? Math.max(0, Math.min(50, Number(minRaw)))
        : cur.min_net_pct;
    const notional_usdt =
      notionalRaw != null && Number.isFinite(Number(notionalRaw))
        ? Math.max(100, Math.min(1_000_000, Number(notionalRaw)))
        : cur.notional_usdt;

    await saveAnalyticsConfig(db, { min_net_pct, notional_usdt }, user.id);
    await syncRuntimeConfig(db, redis);
    const cfg = await tracker.applyConfig({ min_net_pct, notional_usdt });
    return {
      ...cfg,
      open_episodes: tracker.openCount(),
      run: tracker.getRun(),
    };
  });

  app.get("/api/analytics/summary", async (req) => {
    const q = queryFilters(req.query as Record<string, unknown>);
    const summary = await summarizeEpisodes(db, q);
    return {
      summary,
      filters: q,
      live: {
        open_episodes: tracker.openCount(),
        config: tracker.getConfig(),
        run: tracker.getRun(),
      },
    };
  });

  app.get("/api/analytics/episodes", async (req) => {
    const q = queryFilters(req.query as Record<string, unknown>);
    const { episodes, total } = await listEpisodes(db, q);
    return { episodes, total, filters: q };
  });

  app.get("/api/analytics/status", async () => {
    const stored = await loadAnalyticsConfig(db);
    return {
      ok: true,
      stored,
      live: tracker.getConfig(),
      open_episodes: tracker.openCount(),
      run: tracker.getRun(),
    };
  });

  /** Historical priors for rule-based trust bands on the board. */
  app.get("/api/analytics/trust-stats", async () => {
    const stats = await loadTrustStats(db);
    return { stats };
  });

  app.get("/api/analytics/health-online", async (req) => {
    const q = req.query as { window_h?: string };
    const h = Number(q.window_h);
    const windowMs =
      Number.isFinite(h) && h > 0 ? h * 3_600_000 : 24 * 86_400_000;
    return summarizeOnlinePct(db, windowMs);
  });
}
