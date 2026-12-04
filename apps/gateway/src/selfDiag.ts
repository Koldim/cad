/**
 * Periodic self-diag snapshot for MIDAS ops (Telegram digest + P0 mass-offline).
 * Reuses Redis exchange status + autopilot runtime — no new probe network.
 */
import {
  EXCHANGE_IDS,
  RedisKeys,
  parseAutopilotMode,
  type ExchangeHealth,
  type ExchangeId,
} from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { getAutopilotRuntime } from "./autopilotTick.js";
import {
  aggregateSkipLog,
  countCompletes,
  sumRealizedPnl,
} from "./autopilotSkipLog.js";
import { totalLegsPnl } from "./legsPnl.js";
import { formatDigestRu } from "./telegramMessages.js";
import { listPendingCexWhitelist } from "./withdrawAllowlist.js";

const DIAG_LAST_KEY = "diag:last";
const PING_LIST_PREFIX = "diag:pings:";
const PING_LIST_MAX = 288; // ~24h at 5min if always sampled
const STALE_TICK_MS = 5 * 60_000;

export type VenueDiag = {
  id: string;
  health: ExchangeHealth | "unknown";
  ping_ms: number | null;
  last_tick_at: number | null;
  tick_age_ms: number | null;
  stale: boolean;
  ping_median_24h: number | null;
  ping_p95_24h: number | null;
};

/** MIDAS 2.0 day slice for TG digest /status (cutover primary). */
export type DiagMidas2 = {
  cutover: boolean;
  legs_live: boolean;
  legs_ioc: boolean;
  ship_profile: string;
  smoke_max_usdt: number;
  live_min_nr: number;
  regime: string;
  dual_fill: number;
  one_leg: number;
  none: number;
  hedge_ok: number;
  hedge_fail: number;
  /** Dual-leg realized (UI KPI "arb"). */
  legs_pnl_usdt: number;
  /** R1: one_leg realized incl. hedge. */
  legs_one_leg_pnl_usdt: number;
  /** R1: dual + one_leg (red-day guard basis). */
  legs_total_pnl_usdt: number;
  /** R4: leg-level failures today. */
  legs_fail_buy: number;
  legs_fail_sell: number;
  /** R2: rounds with estimated (unknown-currency) fee. */
  legs_fee_est_n: number;
  /** One-leg rounds with no hedge (exposure open). */
  legs_one_leg_open_n: number;
  /** Raw shadow picks (no E1 gate) — diagnostic. */
  shadow_would_take: number;
  shadow_would_pnl_usdt: number;
  /** R3: shadow picks that pass live E1 need. */
  shadow_would_take_e1: number;
  shadow_would_pnl_e1_usdt: number;
  equity_usdt: number;
  inv_pct: number;
  inv_target_pct: number;
  risk_mode: string;
  soft_halt: boolean;
};

export type DiagSnapshot = {
  taken_at: number;
  mode: string;
  size_stage: string;
  armed_at: number | null;
  armed_uptime_h: number | null;
  armable_n: number;
  venues_online: number;
  venues_total: number;
  venues: VenueDiag[];
  worst_ping: { id: string; ping_ms: number } | null;
  stale_n: number;
  offline_ids: string[];
  /** Legacy guided rail (v0.9) — kept for rollback digest only. */
  rounds_24h_completed: number;
  rounds_24h_failed: number;
  pnl_24h: number | null;
  skip_top: string;
  wl_pending_n: number;
  quiet_day: boolean;
  midas2: DiagMidas2 | null;
};

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[i] ?? null;
}

async function loadVenue(
  redis: Redis,
  id: ExchangeId,
  now: number,
): Promise<VenueDiag> {
  const hash = await redis.hgetall(RedisKeys.exchangeStatus(id));
  const health = (hash.health as ExchangeHealth) || "unknown";
  const ping_ms = hash.ping_ms ? Number(hash.ping_ms) : null;
  const last_tick_at = hash.last_tick_at ? Number(hash.last_tick_at) : null;
  const tick_age_ms =
    last_tick_at && last_tick_at > 0 ? Math.max(0, now - last_tick_at) : null;
  const stale =
    health === "online" &&
    (tick_age_ms == null || tick_age_ms > STALE_TICK_MS);

  if (ping_ms != null && Number.isFinite(ping_ms) && ping_ms >= 0) {
    const key = `${PING_LIST_PREFIX}${id}`;
    await redis.lpush(key, `${now}:${Math.round(ping_ms)}`);
    await redis.ltrim(key, 0, PING_LIST_MAX - 1);
    await redis.expire(key, 2 * 86_400);
  }

  const raw = await redis.lrange(`${PING_LIST_PREFIX}${id}`, 0, PING_LIST_MAX - 1);
  const cut = now - 86_400_000;
  const pings: number[] = [];
  for (const row of raw) {
    const [tsS, pingS] = row.split(":");
    const ts = Number(tsS);
    const p = Number(pingS);
    if (Number.isFinite(ts) && ts >= cut && Number.isFinite(p)) pings.push(p);
  }
  pings.sort((a, b) => a - b);

  return {
    id,
    health,
    ping_ms: Number.isFinite(ping_ms as number) ? ping_ms : null,
    last_tick_at,
    tick_age_ms,
    stale,
    ping_median_24h: percentile(pings, 50),
    ping_p95_24h: percentile(pings, 95),
  };
}

async function countFailed(db: pg.Pool, sinceMs: number): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n
     FROM executed_trades
     WHERE mode = 'live'
       AND kind = 'guided'
       AND status IN ('failed', 'abandoned')
       AND COALESCE(ended_at, started_at) >= to_timestamp($1 / 1000.0)`,
    [sinceMs],
  );
  return Number(rows[0]?.n) || 0;
}

export async function runSelfDiag(params: {
  db: pg.Pool;
  redis: Redis;
  settings: Map<string, unknown>;
}): Promise<DiagSnapshot> {
  const { db, redis, settings } = params;
  const now = Date.now();
  const mode = parseAutopilotMode(settings.get("autopilot_mode"));
  const size_stage = String(settings.get("autopilot_size_stage") ?? "S0").replace(
    /"/g,
    "",
  );
  const runtime = getAutopilotRuntime();
  const armed_at = mode === "armed" ? runtime.armed_at : null;
  const armed_uptime_h =
    armed_at != null ? Math.round(((now - armed_at) / 36e5) * 10) / 10 : null;

  const venues: VenueDiag[] = [];
  for (const id of EXCHANGE_IDS) {
    venues.push(await loadVenue(redis, id, now));
  }

  const online = venues.filter((v) => v.health === "online");
  const offline_ids = venues
    .filter((v) => v.health === "down" || v.health === "reconnecting")
    .map((v) => v.id);
  const stale_n = venues.filter((v) => v.stale).length;

  let worst_ping: DiagSnapshot["worst_ping"] = null;
  for (const v of online) {
    if (v.ping_ms == null) continue;
    if (!worst_ping || v.ping_ms > worst_ping.ping_ms) {
      worst_ping = { id: v.id, ping_ms: v.ping_ms };
    }
  }

  const dayMs = 86_400_000;
  const cutover = (() => {
    const v = settings.get("midas2_cutover");
    if (typeof v === "boolean") return v;
    if (typeof v === "string") {
      const s = v.replace(/^"|"$/g, "").toLowerCase();
      return s === "true" || s === "1";
    }
    return false;
  })();

  let midas2: DiagMidas2 | null = null;
  if (cutover) {
    try {
      const { getLegsPublic } = await import("./legsExecutor.js");
      const { getMidas2ShadowPublic } = await import("./midas2Shadow.js");
      const { getMidas2FloatStatus } = await import("./midas2FloatStatus.js");
      const { getFloatRiskPublic } = await import("./midas2FloatRisk.js");
      const legs = await getLegsPublic(db, redis);
      const shadow = getMidas2ShadowPublic();
      const floatSt = await getMidas2FloatStatus(db, redis);
      const risk = await getFloatRiskPublic(db, redis);
      const liveMin = (() => {
        const raw = settings.get("midas2_legs_live_min_nr");
        const n = Number(
          typeof raw === "string" ? raw.replace(/^"|"$/g, "") : raw,
        );
        return Number.isFinite(n) && n > 0 ? n : 0.4;
      })();
      const day = legs.day;
      midas2 = {
        cutover: true,
        legs_live: !!(legs.live_enabled && legs.spot_execute && !legs.halted),
        legs_ioc: !!legs.legs_ioc,
        ship_profile: legs.ship_profile ?? "SHIP_WARMUP",
        smoke_max_usdt: legs.smoke_max_usdt ?? 150,
        live_min_nr: liveMin,
        regime: shadow.regime ?? "—",
        dual_fill: day?.dual_fill ?? 0,
        one_leg: day?.one_leg ?? 0,
        none: day?.none ?? 0,
        hedge_ok: day?.hedge_ok ?? 0,
        hedge_fail: day?.hedge_fail ?? 0,
        legs_pnl_usdt: day?.pnl_usdt ?? 0,
        legs_one_leg_pnl_usdt: day?.one_leg_pnl_usdt ?? 0,
        legs_total_pnl_usdt: totalLegsPnl(day ?? { pnl_usdt: 0, one_leg_pnl_usdt: 0 }),
        legs_fail_buy: day?.fail_buy ?? 0,
        legs_fail_sell: day?.fail_sell ?? 0,
        legs_fee_est_n: day?.fee_est_n ?? 0,
        legs_one_leg_open_n: day?.one_leg_open_n ?? 0,
        shadow_would_take: shadow.day?.would_take ?? 0,
        shadow_would_pnl_usdt: shadow.day?.would_pnl_usdt ?? 0,
        shadow_would_take_e1: shadow.day?.would_take_e1 ?? 0,
        shadow_would_pnl_e1_usdt: shadow.day?.would_pnl_e1_usdt ?? 0,
        equity_usdt:
          floatSt.summary.cash_actual_usdt + floatSt.summary.inv_actual_usdt,
        inv_pct: floatSt.summary.inv_pct_bank,
        inv_target_pct: Math.round(floatSt.inv_frac * 1000) / 10,
        risk_mode: risk.mode,
        soft_halt: risk.soft_halt_until != null && risk.soft_halt_until > now,
      };
    } catch {
      midas2 = null;
    }
  }

  let rounds_24h_completed = 0;
  let rounds_24h_failed = 0;
  let pnl_24h: number | null = null;
  // Legacy guided rail — only for rollback digest when cutover is off.
  if (!cutover) {
    try {
      rounds_24h_completed = await countCompletes(db, now - dayMs);
    } catch {
      /* ignore */
    }
    try {
      rounds_24h_failed = await countFailed(db, now - dayMs);
    } catch {
      /* ignore */
    }
    try {
      pnl_24h = await sumRealizedPnl(db, now - dayMs);
    } catch {
      /* ignore */
    }
  } else if (midas2) {
    rounds_24h_completed = midas2.dual_fill + midas2.one_leg;
    rounds_24h_failed = midas2.hedge_fail;
    pnl_24h = midas2.legs_pnl_usdt;
  }

  let skip_top = "—";
  if (cutover && midas2) {
    skip_top =
      midas2.regime === "quiet"
        ? `E1 ≥${midas2.live_min_nr.toFixed(2)} · regime quiet`
        : `E1 ≥${midas2.live_min_nr.toFixed(2)} · regime ${midas2.regime}`;
  } else {
    try {
      const skips = await aggregateSkipLog(redis, now - dayMs);
      if (skips.n === 0) skip_top = "нет skip за 24h";
      else if (skips.skip_top && skips.skip_top !== "—")
        skip_top = skips.skip_top;
    } catch {
      /* ignore */
    }
  }

  let wl_pending_n = 0;
  try {
    wl_pending_n = (await listPendingCexWhitelist(db)).length;
  } catch {
    /* ignore */
  }

  const quiet_day = midas2
    ? midas2.dual_fill + midas2.one_leg + midas2.none === 0
    : rounds_24h_completed === 0 && rounds_24h_failed === 0;

  const snap: DiagSnapshot = {
    taken_at: now,
    mode,
    size_stage,
    armed_at,
    armed_uptime_h,
    armable_n: midas2
      ? midas2.shadow_would_take
      : runtime.armable_n,
    venues_online: online.length,
    venues_total: EXCHANGE_IDS.length,
    venues,
    worst_ping,
    stale_n,
    offline_ids,
    rounds_24h_completed,
    rounds_24h_failed,
    pnl_24h,
    skip_top,
    wl_pending_n,
    quiet_day,
    midas2,
  };

  await redis.set(DIAG_LAST_KEY, JSON.stringify(snap), "EX", 86_400);
  return snap;
}

export async function getLastDiag(redis: Redis): Promise<DiagSnapshot | null> {
  const raw = await redis.get(DIAG_LAST_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DiagSnapshot;
  } catch {
    return null;
  }
}

/** Format daily digest / check (P2) — русский, структурированный. */
export function formatDigest(
  snap: DiagSnapshot,
  opts?: { kind?: "daily" | "check"; ymd?: string },
): string {
  return formatDigestRu(snap, opts);
}
