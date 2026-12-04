/**
 * MIDAS ops Telegram T0+T1: P0/P1 alerts + daily digest + self-diag loop.
 * Config: Admin UI (preferred) or env fallback.
 */
import type { ExecutedTrade, ExchangeStatus } from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { listProcesses } from "./autopilotProcesses.js";
import { opsLog } from "./opsLog.js";
import { runSelfDiag, type DiagSnapshot } from "./selfDiag.js";
import {
  formatDegradeRu,
  formatDigestRu,
  formatHaltRu,
  formatMassOfflineRu,
  formatRoundFailRu,
  formatRoundOkRu,
  formatRoundStartRu,
  formatStuckRu,
  formatTestRu,
  formatVenueFlapRu,
  formatWlNewRu,
  formatWlRemindRu,
} from "./telegramMessages.js";
import {
  loadSettingsFromRedis,
  resolveTelegramConfig,
  resolveTelegramConfigRedis,
  telegramNotifyStartEnabled,
  telegramSend,
  telegramStuckMin,
  type TelegramConfig,
} from "./telegramNotify.js";
import { listPendingCexWhitelist } from "./withdrawAllowlist.js";

const DEDUPE_PREFIX = "notify:dedupe:";
const DIGEST_SENT_PREFIX = "notify:digest:";
const WL_SEEN_KEY = "notify:wl_seen";
const DEGRADE_PREFIX = "notify:degrade:";
const MASS_OFFLINE_MIN = 3;
const DEFAULT_STUCK_MIN = 45;
const DEFAULT_DIAG_MS = 10 * 60_000;
const DEFAULT_DIGEST_HOUR_UTC7 = 9;
const FLAP_COOLDOWN_SEC = 45 * 60;
const WL_REMIND_SEC = 6 * 3600;
const DEGRADE_HOLD_MS = 30 * 60_000;

let opsMasterKey = process.env.MASTER_KEY ?? "";

function digestHourUtc7(): number {
  const n = Number(
    process.env.TELEGRAM_DIGEST_HOUR_UTC7 ?? DEFAULT_DIGEST_HOUR_UTC7,
  );
  return Number.isFinite(n)
    ? Math.min(23, Math.max(0, Math.floor(n)))
    : DEFAULT_DIGEST_HOUR_UTC7;
}

function diagIntervalMs(): number {
  const n = Number(process.env.OPS_DIAG_INTERVAL_MS ?? DEFAULT_DIAG_MS);
  return Number.isFinite(n) && n >= 60_000 ? n : DEFAULT_DIAG_MS;
}

function nowUtc7(): { ymd: string; hour: number } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return {
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
  };
}

async function once(
  redis: Redis,
  key: string,
  ttlSec: number,
): Promise<boolean> {
  const r = await redis.set(`${DEDUPE_PREFIX}${key}`, "1", "EX", ttlSec, "NX");
  return r === "OK";
}

async function loadSettingsMap(db: pg.Pool): Promise<Map<string, unknown>> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  const m = new Map<string, unknown>();
  for (const r of rows) m.set(r.key, r.value_json);
  return m;
}

async function cfgFor(redis: Redis): Promise<TelegramConfig> {
  return resolveTelegramConfigRedis(redis, opsMasterKey);
}

export async function notifyHaltP0(params: {
  redis: Redis;
  reason: string;
  burn_usdt?: number;
  na_n?: number;
}): Promise<void> {
  const { redis, reason } = params;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  if (!(await once(redis, `halt:${reason}`, 6 * 3600))) return;
  await telegramSend(
    formatHaltRu({
      reason,
      burn_usdt: params.burn_usdt,
      na_n: params.na_n,
    }),
    cfg,
  );
}

/** MIDAS 2.0 P0 — Halt / hard flatten / hedge fail. */
export async function notifyMidas2P0(params: {
  redis: Redis;
  title: string;
  detail: string;
  dedupeKey: string;
  dedupeSec?: number;
}): Promise<void> {
  const { redis, title, detail, dedupeKey } = params;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  const ttl = params.dedupeSec ?? 3600;
  if (!(await once(redis, `m2:${dedupeKey}`, ttl))) return;
  await telegramSend(
    `P0 MIDAS 2.0 · ${title}\n${detail.slice(0, 400)}`,
    cfg,
  );
}

/** MIDAS 2.0 P1 — dual_fill / soft halt (low noise). */
export async function notifyMidas2P1(params: {
  redis: Redis;
  title: string;
  detail: string;
  dedupeKey: string;
  dedupeSec?: number;
}): Promise<void> {
  const { redis, title, detail, dedupeKey } = params;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  const ttl = params.dedupeSec ?? 900;
  if (!(await once(redis, `m2p1:${dedupeKey}`, ttl))) return;
  await telegramSend(
    `P1 MIDAS 2.0 · ${title}\n${detail.slice(0, 400)}`,
    cfg,
  );
}

export async function notifyRoundFailP0(params: {
  redis: Redis;
  trade: ExecutedTrade;
  outcome: string;
}): Promise<void> {
  const { redis, trade, outcome } = params;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  if (!(await once(redis, `round:${trade.id}`, 86_400))) return;
  const pnl = Number(trade.realized_pnl_usdt);
  const pnlS = Number.isFinite(pnl)
    ? `${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}`
    : "—";
  const why = (trade.failure_reason || trade.notes || outcome || "—").slice(
    0,
    180,
  );
  await telegramSend(
    formatRoundFailRu({
      outcome,
      symbol: trade.symbol,
      buy: trade.buy_exchange,
      sell: trade.sell_exchange,
      network: trade.network,
      pnl: pnlS,
      why,
      idShort: trade.id.slice(0, 8),
    }),
    cfg,
  );
}

/** T1 P1: successful complete with PnL. */
export async function notifyRoundOkP1(params: {
  redis: Redis;
  trade: ExecutedTrade;
}): Promise<void> {
  const { redis, trade } = params;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  if (!(await once(redis, `round_ok:${trade.id}`, 86_400))) return;
  const pnl = Number(trade.realized_pnl_usdt);
  const pnlS = Number.isFinite(pnl)
    ? `${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}`
    : "—";
  let durationMin: number | null = null;
  if (trade.started_at && trade.ended_at) {
    durationMin = Math.max(
      0,
      Math.round((trade.ended_at - trade.started_at) / 60_000),
    );
  }
  await telegramSend(
    formatRoundOkRu({
      symbol: trade.symbol,
      buy: trade.buy_exchange,
      sell: trade.sell_exchange,
      network: trade.network,
      pnl: pnlS,
      durationMin,
      idShort: trade.id.slice(0, 8),
    }),
    cfg,
  );
}

/** T2 optional P1: round auto-started (admin toggle). */
export async function notifyRoundStartP1(params: {
  redis: Redis;
  tradeId: string;
  symbol: string;
  buy: string;
  sell: string;
  amountUsdt: number;
  aesScore?: number | null;
}): Promise<void> {
  const { redis } = params;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  let settings: Map<string, unknown>;
  try {
    settings = await loadSettingsFromRedis(redis);
  } catch {
    return;
  }
  if (!telegramNotifyStartEnabled(settings)) return;
  if (!(await once(redis, `round_start:${params.tradeId}`, 86_400))) return;
  await telegramSend(
    formatRoundStartRu({
      symbol: params.symbol,
      buy: params.buy,
      sell: params.sell,
      amountUsdt: params.amountUsdt,
      aesScore: params.aesScore ?? null,
      idShort: params.tradeId.slice(0, 8),
    }),
    cfg,
  );
}

/** T1 P1: venue health flap (offline↔online), cooldown per venue. */
export async function notifyVenueFlapP1(params: {
  redis: Redis;
  prev: string;
  st: ExchangeStatus;
}): Promise<void> {
  const { redis, prev, st } = params;
  const interesting =
    (prev === "online" &&
      (st.health === "down" || st.health === "reconnecting")) ||
    ((prev === "down" || prev === "reconnecting" || prev === "degraded") &&
      st.health === "online");
  if (!interesting) return;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  if (!(await once(redis, `flap:${st.id}:${st.health}`, FLAP_COOLDOWN_SEC))) {
    return;
  }
  await telegramSend(
    formatVenueFlapRu({
      exchange: st.id,
      from: prev,
      to: st.health,
      pingMs: st.ping_ms,
    }),
    cfg,
  );
}

export async function maybeNotifyMassOfflineP0(
  redis: Redis,
  snap: DiagSnapshot,
): Promise<void> {
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  if (snap.offline_ids.length < MASS_OFFLINE_MIN) return;
  const key = `mass_off:${snap.offline_ids.slice().sort().join(",")}`;
  if (!(await once(redis, key, 3600))) return;
  await telegramSend(
    formatMassOfflineRu({
      offline: snap.offline_ids,
      total: snap.venues_total,
      online: snap.venues_online,
      mode: snap.mode,
    }),
    cfg,
  );
}

async function maybeNotifyStuckP0(redis: Redis): Promise<void> {
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  let stuckMin = DEFAULT_STUCK_MIN;
  try {
    const settings = await loadSettingsFromRedis(redis);
    stuckMin = telegramStuckMin(settings);
  } catch {
    /* default */
  }
  const stuckAgeMs = stuckMin * 60_000;
  const now = Date.now();
  let procs: Awaited<ReturnType<typeof listProcesses>> = [];
  try {
    procs = await listProcesses(redis);
  } catch {
    return;
  }
  for (const p of procs) {
    if (p.kind === "halted_notice" || p.kind === "veto_pending") continue;
    const age = now - (p.updated_at || p.created_at || now);
    if (age < stuckAgeMs) continue;
    if (!(await once(redis, `stuck:${p.id}`, 3600))) continue;
    const ageMin = Math.round(age / 60_000);
    await telegramSend(
      formatStuckRu({
        ageMin,
        symbol: p.symbol,
        buy: p.buy_exchange,
        sell: p.sell_exchange,
        state: p.state,
        phase: p.panel?.phase ?? "—",
        idShort: p.id.slice(0, 8),
      }),
      cfg,
    );
  }
}

async function maybeSendDigest(
  redis: Redis,
  snap: DiagSnapshot,
): Promise<void> {
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  const { ymd, hour } = nowUtc7();
  if (hour !== digestHourUtc7()) return;
  const sentKey = `${DIGEST_SENT_PREFIX}${ymd}`;
  const ok = await redis.set(sentKey, "1", "EX", 2 * 86_400, "NX");
  if (ok !== "OK") return;
  // Cutover digest already embeds Legs + shadow dual-KPI; avoid v0.9 append.
  let text = formatDigestRu(snap, { kind: "daily", ymd });
  if (!snap.midas2?.cutover) {
    try {
      const {
        formatMidas2ShadowDigest,
        loadMidas2DayForDigest,
        getMidas2ShadowPublic,
      } = await import("./midas2Shadow.js");
      const pub = getMidas2ShadowPublic();
      if (pub.enabled) {
        const day = await loadMidas2DayForDigest(redis);
        text = `${text}\n\n${formatMidas2ShadowDigest(day)}`;
      }
    } catch {
      /* shadow digest optional */
    }
  }
  const sent = await telegramSend(text, cfg);
  if (!sent) {
    await redis.del(sentKey);
  } else {
    opsLog({
      scope: "telegram",
      message: "daily digest sent",
      meta: { ymd },
    });
  }
}

/** T1: new WL pending items + rare remind for backlog. */
async function maybeNotifyWhitelistP1(
  db: pg.Pool,
  redis: Redis,
): Promise<void> {
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  let items: Awaited<ReturnType<typeof listPendingCexWhitelist>> = [];
  try {
    items = await listPendingCexWhitelist(db);
  } catch {
    return;
  }
  const seenRaw = await redis.smembers(WL_SEEN_KEY);
  const seen = new Set(seenRaw);
  const nowIds = new Set(items.map((i) => i.id));

  // First boot after T1: seed current queue silently (no flood).
  if (seenRaw.length === 0 && items.length > 0) {
    if (items.length) await redis.sadd(WL_SEEN_KEY, ...items.map((i) => i.id));
    await redis.set(`${DEDUPE_PREFIX}wl_remind_batch`, "1", "EX", WL_REMIND_SEC);
    return;
  }

  // Drop seen ids that are no longer pending
  for (const id of seen) {
    if (!nowIds.has(id)) await redis.srem(WL_SEEN_KEY, id);
  }

  for (const it of items) {
    if (seen.has(it.id)) continue;
    await redis.sadd(WL_SEEN_KEY, it.id);
    if (!(await once(redis, `wl_new:${it.id}`, 7 * 86_400))) continue;
    const addr = it.address.length > 14
      ? `${it.address.slice(0, 8)}…${it.address.slice(-4)}`
      : it.address;
    await telegramSend(
      formatWlNewRu({
        addOn: it.add_on,
        dest: it.dest,
        asset: it.asset,
        network: it.network,
        addressShort: addr,
        nPending: items.length,
      }),
      cfg,
    );
  }

  if (items.length === 0) return;
  if (!(await once(redis, "wl_remind_batch", WL_REMIND_SEC))) return;
  // Only remind if something has been pending (seen) — not brand-new first sight
  const lingering = items.filter((i) => seen.has(i.id));
  if (lingering.length === 0) return;
  const sample = lingering
    .slice(0, 3)
    .map((i) => `${i.asset}/${i.network} на ${i.add_on}`)
    .join("; ");
  await telegramSend(
    formatWlRemindRu({ nPending: items.length, sample }),
    cfg,
  );
}

/** T1: sustained stale tick or ping >> median for ≥30 min. */
async function maybeNotifyDegradeP1(
  redis: Redis,
  snap: DiagSnapshot,
): Promise<void> {
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) return;
  const now = Date.now();

  for (const v of snap.venues) {
    if (v.health !== "online") {
      await redis.del(`${DEGRADE_PREFIX}stale:${v.id}`);
      await redis.del(`${DEGRADE_PREFIX}ping:${v.id}`);
      continue;
    }

    // stale
    const staleKey = `${DEGRADE_PREFIX}stale:${v.id}`;
    if (v.stale) {
      const raw = await redis.get(staleKey);
      const since = raw ? Number(raw) : NaN;
      if (!Number.isFinite(since)) {
        await redis.set(staleKey, String(now), "EX", 86_400);
      } else if (now - since >= DEGRADE_HOLD_MS) {
        if (await once(redis, `degrade_stale:${v.id}`, 2 * 3600)) {
          const heldMin = Math.round((now - since) / 60_000);
          await telegramSend(
            formatDegradeRu({
              kind: "stale",
              exchange: v.id,
              detail: `last tick ${v.tick_age_ms != null ? Math.round(v.tick_age_ms / 1000) + " с назад" : "нет"}`,
              heldMin,
            }),
            cfg,
          );
        }
      }
    } else {
      await redis.del(staleKey);
    }

    // ping vs 24h median
    const pingKey = `${DEGRADE_PREFIX}ping:${v.id}`;
    const med = v.ping_median_24h;
    const cur = v.ping_ms;
    const hot =
      med != null &&
      med > 0 &&
      cur != null &&
      cur > med * 2 &&
      cur >= 200;
    if (hot) {
      const raw = await redis.get(pingKey);
      const since = raw ? Number(raw) : NaN;
      if (!Number.isFinite(since)) {
        await redis.set(pingKey, String(now), "EX", 86_400);
      } else if (now - since >= DEGRADE_HOLD_MS) {
        if (await once(redis, `degrade_ping:${v.id}`, 2 * 3600)) {
          const heldMin = Math.round((now - since) / 60_000);
          await telegramSend(
            formatDegradeRu({
              kind: "ping",
              exchange: v.id,
              detail: `сейчас ${Math.round(cur)} мс · медиана 24ч ${Math.round(med)} мс`,
              heldMin,
            }),
            cfg,
          );
        }
      }
    } else {
      await redis.del(pingKey);
    }
  }
}

export async function runOpsDiagTick(
  db: pg.Pool,
  redis: Redis,
): Promise<DiagSnapshot | null> {
  try {
    const settings = await loadSettingsMap(db);
    const snap = await runSelfDiag({ db, redis, settings });
    await maybeNotifyMassOfflineP0(redis, snap);
    await maybeNotifyStuckP0(redis);
    await maybeNotifyWhitelistP1(db, redis);
    await maybeNotifyDegradeP1(redis, snap);
    await maybeSendDigest(redis, snap);
    return snap;
  } catch (err) {
    opsLog({
      level: "warn",
      scope: "telegram",
      message: "diag tick failed",
      err,
    });
    return null;
  }
}

/** Short connectivity test. */
export async function sendTelegramTest(
  redis: Redis,
  masterKey?: string,
): Promise<{ ok: boolean; enabled: boolean; error?: string; source?: string }> {
  if (masterKey) opsMasterKey = masterKey;
  const cfg = await cfgFor(redis);
  if (!cfg.enabled) {
    return {
      ok: false,
      enabled: false,
      source: cfg.source,
      error:
        "Telegram не готов: включите в Админке, укажите chat id и bot token (или env)",
    };
  }
  const ok = await telegramSend(formatTestRu(cfg.source), cfg);
  return {
    ok,
    enabled: true,
    source: cfg.source,
    error: ok ? undefined : "send failed",
  };
}

/** Send current self-diag snapshot (Admin «Проверка»). */
export async function sendTelegramStateCheck(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey?: string;
}): Promise<{
  ok: boolean;
  enabled: boolean;
  error?: string;
  source?: string;
  snapshot?: DiagSnapshot;
}> {
  if (params.masterKey) opsMasterKey = params.masterKey;
  const settings = await loadSettingsMap(params.db);
  const cfg = resolveTelegramConfig(settings, opsMasterKey);
  const snap = await runSelfDiag({
    db: params.db,
    redis: params.redis,
    settings,
  });
  if (!cfg.enabled) {
    return {
      ok: false,
      enabled: false,
      source: cfg.source,
      snapshot: snap,
      error: "Telegram не готов — сохраните token/chat в Админке",
    };
  }
  const { ymd } = nowUtc7();
  const text = formatDigestRu(snap, { kind: "check", ymd });
  const sent = await telegramSend(text, cfg);
  return {
    ok: sent,
    enabled: true,
    source: cfg.source,
    snapshot: snap,
    error: sent ? undefined : "send failed",
  };
}

let started = false;

/** Start background diag/digest loop (idempotent). */
export function startTelegramOpsLoop(
  db: pg.Pool,
  redis: Redis,
  masterKey?: string,
): void {
  if (started) return;
  started = true;
  if (masterKey) opsMasterKey = masterKey;
  const ms = diagIntervalMs();
  opsLog({
    scope: "telegram",
    message: `ops loop on · interval ${ms}ms · config from admin/env`,
  });
  setTimeout(() => {
    void runOpsDiagTick(db, redis);
  }, 15_000);
  setInterval(() => {
    void runOpsDiagTick(db, redis);
  }, ms);
}
