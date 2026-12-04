/**
 * AP2 Advise tick: score live spreads → Redis candidates + shadow_log.
 * No auto-start (AP4).
 */
import {
  DEFAULT_FEE_TABLE,
  DEFAULT_ROUTE_MAX_FEE_USDT,
  EXCHANGE_IDS,
  RedisKeys,
  applyBoardInventoryToNet,
  applyWithdrawFeeToSpread,
  estimateBoardRebalanceFee,
  parseAutopilotMode,
  parseAutopilotPolicy,
  pickTransferRoute,
  scoreAutopilotAes,
  suggestRoundAmountUsdt,
  tokenBaseFromSymbol,
  type AutopilotMode,
  type AutopilotPolicy,
  type BalancesAggregate,
  type BookLevel,
  type ExchangeId,
  type FeeTable,
  type OrderBook,
  type SpreadRow,
  type WalletAssetStatus,
} from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { executeVetoStart } from "./autopilotArmedStart.js";
import {
  bookThresholds,
  clampBookAmount,
  countRiskySlots,
  deployedUsdt,
  hasAssetLock,
  hasVenueMutex,
  isRiskyLocalHalt,
  loadChampionConfig,
  maxRiskySlots,
  stageUsesDepth,
  type ChampionBook,
} from "./autopilotChampion.js";
import {
  getHaltInfo,
  isRouteOnCooldown,
  maybeAutoAbortEdgeGone,
  maybeTriggerBurnHalt,
  routeCooldownKey,
} from "./autopilotLearning.js";
import {
  cancelAllVetoPending,
  countActiveGuided,
  createVetoProcess,
  findVetoPending,
  listProcesses,
  pruneStaleProcesses,
  saveProcess,
} from "./autopilotProcesses.js";
import {
  availableUsdt,
  computeReservedUsdt,
  hasDuplicateRoute,
} from "./autopilotReservation.js";
import {
  ingestLiveProbe,
  loadRegimeState,
  saveRegimeState,
  stepRegime,
  toRegimePublic,
  type RegimePublic,
} from "./autopilotRegime.js";
import { loadAutopilotStatsBundle } from "./autopilotStats.js";
import {
  appendSkipLog,
  classifySkipReason,
  setLastEvent,
} from "./autopilotSkipLog.js";
import { audit } from "./db.js";
import { opsLog } from "./opsLog.js";

export type AutopilotCandidateView = {
  spread_id: string;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  network: string | null;
  amount_usdt: number;
  all_in_net_pct: number;
  all_in_net_usdt: number;
  aes_score: number;
  armable: boolean;
  reasons: string[];
  inventory_sink_score: number;
  survival_gap_ms: number | null;
  policy?: AutopilotPolicy;
  /** CHAMPION_HARDEN book when armable (or best attempt). */
  book?: ChampionBook | null;
  book_need_pct?: number | null;
  book_sticky_ms?: number | null;
  regime?: string | null;
};

type Runtime = {
  mode: AutopilotMode;
  last_tick_at: number | null;
  last_heartbeat_at: number | null;
  last_heartbeat_by: string | null;
  /** When Armed was last entered (session timer start). */
  armed_at: number | null;
  candidates: AutopilotCandidateView[];
  armable_n: number;
  error: string | null;
  halt_reason: string | null;
  regime?: RegimePublic | null;
  champion?: {
    enabled: boolean;
    stage: string;
    careful_need: number;
    risky_need: number | null;
  } | null;
};

const runtime: Runtime = {
  mode: "off",
  last_tick_at: null,
  last_heartbeat_at: null,
  last_heartbeat_by: null,
  armed_at: null,
  candidates: [],
  armable_n: 0,
  error: null,
  halt_reason: null,
  regime: null,
  champion: null,
};

const ARMED_AT_KEY = "autopilot:armed_at";

async function persistArmedAt(redis: Redis, at: number | null): Promise<void> {
  if (at == null) {
    await redis.del(ARMED_AT_KEY);
    return;
  }
  await redis.set(ARMED_AT_KEY, String(at));
}

async function loadArmedAt(redis: Redis): Promise<number | null> {
  const raw = await redis.get(ARMED_AT_KEY);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

let tickTimer: ReturnType<typeof setInterval> | null = null;
let ticking = false;
let lastVetoSkipLogAt = 0;
let lastIdleSweepAt = 0;
const IDLE_SWEEP_INTERVAL_MS = 60_000;
/** spread_id → last shadow log ms (throttle DB writes) */
const shadowThrottle = new Map<string, number>();
const SHADOW_TTL_MS = 5 * 60_000;

export function getAutopilotRuntime(): Runtime {
  return runtime;
}

export async function setAutopilotMode(
  _db: pg.Pool,
  redis: Redis,
  mode: AutopilotMode,
  opts?: { refreshArmedAt?: boolean },
): Promise<void> {
  const prev = runtime.mode;
  runtime.mode = mode;
  await redis.set("autopilot:mode", mode);
  if (mode === "armed") {
    const refresh = opts?.refreshArmedAt === true || prev !== "armed";
    if (refresh || runtime.armed_at == null) {
      runtime.armed_at = Date.now();
      await persistArmedAt(redis, runtime.armed_at);
    }
  } else if (prev === "armed" || runtime.armed_at != null) {
    runtime.armed_at = null;
    await persistArmedAt(redis, null);
  }
}

/**
 * Legacy: idle no longer auto-disarms Armed.
 * Kept so status clients that read idle_deadline_at get null (no countdown).
 */
export function armedIdleDeadline(
  _armedAt: number | null,
  _idleMin: number,
): number | null {
  return null;
}

function numSetting(map: Map<string, unknown>, key: string, d: number): number {
  const n = Number(map.get(key));
  return Number.isFinite(n) ? n : d;
}

function boolSetting(
  map: Map<string, unknown>,
  key: string,
  d: boolean,
): boolean {
  const v = map.get(key);
  if (v === true || v === false) return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return d;
}

/** Uppercase asset tickers from jsonb array / CSV setting. */
function stringListSetting(
  map: Map<string, unknown>,
  key: string,
  d: string[],
): string[] {
  const v = map.get(key);
  // Missing key → default. Explicit [] / "" → empty (do not fall back).
  if (v == null) return d.map((x) => x.toUpperCase());
  const raw: unknown[] = Array.isArray(v)
    ? v
    : typeof v === "string"
      ? (() => {
          const trimmed = v.trim();
          if (!trimmed) return [];
          try {
            const p = JSON.parse(trimmed) as unknown;
            return Array.isArray(p) ? p : trimmed.split(/[,\s]+/).filter(Boolean);
          } catch {
            return trimmed.split(/[,\s]+/).filter(Boolean);
          }
        })()
      : [];
  return [
    ...new Set(
      raw
        .map((x) => String(x).trim().toUpperCase())
        .filter((x) => x.length > 0),
    ),
  ];
}

/**
 * Learning asset soft-ban default: empty.
 * Prior episode-study list (NEAR/TIA/…) blocked overnight ≥1.2% edges;
 * operator can still set `autopilot_asset_soft_ban` via settings if needed.
 */
const DEFAULT_LEARNING_ASSET_SOFT_BAN: string[] = [];

async function loadFees(redis: Redis): Promise<FeeTable> {
  try {
    const raw = await redis.get(RedisKeys.fees);
    if (!raw) {
      return { ...DEFAULT_FEE_TABLE, taker: { ...DEFAULT_FEE_TABLE.taker } };
    }
    const parsed = JSON.parse(raw) as FeeTable;
    return {
      taker: {
        bybit: Number(parsed.taker?.bybit ?? DEFAULT_FEE_TABLE.taker.bybit),
        gate: Number(parsed.taker?.gate ?? DEFAULT_FEE_TABLE.taker.gate),
        bingx: Number(parsed.taker?.bingx ?? DEFAULT_FEE_TABLE.taker.bingx),
        okx: Number(parsed.taker?.okx ?? DEFAULT_FEE_TABLE.taker.okx),
        kucoin: Number(parsed.taker?.kucoin ?? DEFAULT_FEE_TABLE.taker.kucoin),
        bitunix: Number(
          parsed.taker?.bitunix ?? DEFAULT_FEE_TABLE.taker.bitunix,
        ),
        coinw: Number(parsed.taker?.coinw ?? DEFAULT_FEE_TABLE.taker.coinw),
        phemex: Number(
          parsed.taker?.phemex ?? DEFAULT_FEE_TABLE.taker.phemex,
        ),
        xt: Number(parsed.taker?.xt ?? DEFAULT_FEE_TABLE.taker.xt),
        blofin: Number(parsed.taker?.blofin ?? DEFAULT_FEE_TABLE.taker.blofin),
      },
      withdraw_pct: Number(
        parsed.withdraw_pct ?? DEFAULT_FEE_TABLE.withdraw_pct,
      ),
    };
  } catch {
    return { ...DEFAULT_FEE_TABLE, taker: { ...DEFAULT_FEE_TABLE.taker } };
  }
}

function parseBookRaw(
  exchange: ExchangeId,
  symbol: string,
  raw: string | null,
): OrderBook | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      bids?: BookLevel[];
      asks?: BookLevel[];
      ts?: number;
    };
    if (!parsed.bids?.length || !parsed.asks?.length) return null;
    return {
      exchange,
      symbol,
      bids: parsed.bids,
      asks: parsed.asks,
      ts: parsed.ts ?? Date.now(),
    };
  } catch {
    return null;
  }
}

/** One MGET for all tick books — avoids 2×N sequential GETs (UI lag under load). */
async function loadBooksMap(
  redis: Redis,
  pairs: Array<{ exchange: ExchangeId; symbol: string }>,
): Promise<Map<string, OrderBook>> {
  const out = new Map<string, OrderBook>();
  if (!pairs.length) return out;
  const uniq = new Map<string, { exchange: ExchangeId; symbol: string }>();
  for (const p of pairs) {
    uniq.set(`${p.exchange}|${p.symbol}`, p);
  }
  const list = [...uniq.values()];
  const keys = list.map((p) => RedisKeys.book(p.exchange, p.symbol));
  const raws = await redis.mget(...keys);
  for (let i = 0; i < list.length; i++) {
    const p = list[i]!;
    const book = parseBookRaw(p.exchange, p.symbol, raws[i] ?? null);
    if (book) out.set(`${p.exchange}|${p.symbol}`, book);
  }
  return out;
}

function parseWalletRaw(raw: string | null): WalletAssetStatus | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as WalletAssetStatus;
  } catch {
    return undefined;
  }
}

async function loadWalletsMap(
  redis: Redis,
  pairs: Array<{ exchange: ExchangeId; asset: string }>,
): Promise<Map<string, WalletAssetStatus>> {
  const out = new Map<string, WalletAssetStatus>();
  if (!pairs.length) return out;
  const uniq = new Map<string, { exchange: ExchangeId; asset: string }>();
  for (const p of pairs) {
    uniq.set(`${p.exchange}|${p.asset}`, p);
  }
  const list = [...uniq.values()];
  const keys = list.map((p) => RedisKeys.wallet(p.exchange, p.asset));
  const raws = await redis.mget(...keys);
  for (let i = 0; i < list.length; i++) {
    const p = list[i]!;
    const w = parseWalletRaw(raws[i] ?? null);
    if (w) out.set(`${p.exchange}|${p.asset}`, w);
  }
  return out;
}

let statsBundleCache: {
  at: number;
  key: string;
  value: Awaited<ReturnType<typeof loadAutopilotStatsBundle>>;
} | null = null;
const STATS_CACHE_MS = 8_000;

async function dailyGuidedNotionalUsed(db: pg.Pool): Promise<number> {
  const { rows } = await db.query<{ used: string }>(
    `SELECT COALESCE(SUM(notional_usdt), 0)::text AS used
     FROM executed_trades
     WHERE kind = 'guided'
       AND status IN ('completed', 'failed', 'abandoned', 'in_progress')
       AND started_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`,
  );
  const n = Number(rows[0]?.used ?? 0);
  return Number.isFinite(n) ? n : 0;
}

async function loadSettingsMap(db: pg.Pool): Promise<Map<string, unknown>> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  return new Map(rows.map((r) => [r.key, r.value_json]));
}

const LIVE_EX = new Set<string>(EXCHANGE_IDS);

/** Parser publishes up to 800; board must not silently starve to a tiny top-N. */
const SPREADS_READ_MAX = 800;
const SPREADS_SCORE_MAX = 400;

async function readSpreads(redis: Redis): Promise<SpreadRow[]> {
  // Pull the full published window so fee-heavier / quieter venues are not
  // starved by a global top-80 cut (ghost venues still filtered by LIVE_EX).
  const ids = await redis.zrevrange(
    RedisKeys.spreadsIndex,
    0,
    SPREADS_READ_MAX - 1,
  );
  const out: SpreadRow[] = [];
  for (const id of ids) {
    const raw = await redis.get(RedisKeys.spread(id));
    if (!raw) continue;
    try {
      const row = JSON.parse(raw) as SpreadRow;
      if (!LIVE_EX.has(row.buy_exchange) || !LIVE_EX.has(row.sell_exchange)) {
        continue;
      }
      out.push(row);
      if (out.length >= SPREADS_SCORE_MAX) break;
    } catch {
      /* skip */
    }
  }
  return out;
}

async function readBalances(redis: Redis): Promise<BalancesAggregate | null> {
  const raw = await redis.get(RedisKeys.balancesAggregate);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BalancesAggregate;
  } catch {
    return null;
  }
}

async function readUsdtWallets(
  redis: Redis,
): Promise<Partial<Record<string, WalletAssetStatus>>> {
  const out: Partial<Record<string, WalletAssetStatus>> = {};
  for (const ex of EXCHANGE_IDS) {
    const raw = await redis.get(RedisKeys.wallet(ex, "USDT"));
    if (!raw) continue;
    try {
      out[ex] = JSON.parse(raw) as WalletAssetStatus;
    } catch {
      /* skip */
    }
  }
  return out;
}

export async function runAutopilotTick(
  db: pg.Pool,
  redis: Redis,
  masterKey?: string,
): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const settings = await loadSettingsMap(db);
    // MIDAS 2.0 stage-1 shadow (no orders) — independent of v0.9 Armed path
    // Float-risk before shadow so soft-halt applies same tick
    try {
      const { runMidas2FloatRiskTick } = await import("./midas2FloatRisk.js");
      await runMidas2FloatRiskTick({
        redis,
        settings,
        db,
        masterKey,
        userId: runtime.last_heartbeat_by || "float_risk",
      });
    } catch (err) {
      opsLog({
        level: "warn",
        scope: "midas2",
        message: "float-risk hook failed",
        meta: { err: err instanceof Error ? err.message : String(err) },
      });
    }
    try {
      const { runMidas2ShadowTick } = await import("./midas2Shadow.js");
      await runMidas2ShadowTick({ redis, settings });
    } catch (err) {
      opsLog({
        level: "warn",
        scope: "midas2",
        message: "shadow hook failed",
        meta: { err: err instanceof Error ? err.message : String(err) },
      });
    }
    // Tiny live legs (stage 3) — only when midas2_live + midas2_spot_execute
    try {
      const { runMidas2LegsTick } = await import("./legsTick.js");
      await runMidas2LegsTick({ db, redis, settings, masterKey });
    } catch (err) {
      opsLog({
        level: "warn",
        scope: "midas2",
        message: "legs tick hook failed",
        meta: { err: err instanceof Error ? err.message : String(err) },
      });
    }
    let mode = parseAutopilotMode(settings.get("autopilot_mode"));
    runtime.mode = mode;
    const haltInfo = await getHaltInfo(redis);
    runtime.halt_reason = mode === "halt" ? (haltInfo?.reason ?? "halt") : null;

    // Drop ghost tabs (ended / missing trade left after restart)
    try {
      await pruneStaleProcesses(db, redis);
    } catch {
      /* non-fatal */
    }

    // Idle alt → USDT sweep (stranded inventory from failed/abandoned rounds).
    // Disabled when midas2 float is protected / explicit off — otherwise
    // CORE4 seed inventory gets liquidated within a minute.
    if (masterKey && (mode === "armed" || mode === "advise")) {
      const sweepEnabled = boolSetting(
        settings,
        "autopilot_idle_sweep",
        true,
      );
      const floatProtect =
        boolSetting(settings, "midas2_float_protect", false) ||
        boolSetting(settings, "midas2_shadow", false);
      const nowSweep = Date.now();
      if (
        sweepEnabled &&
        !floatProtect &&
        nowSweep - lastIdleSweepAt >= IDLE_SWEEP_INTERVAL_MS
      ) {
        lastIdleSweepAt = nowSweep;
        try {
          const { sweepIdleAltInventory } = await import(
            "./inventoryRecover.js"
          );
          void sweepIdleAltInventory({
            db,
            redis,
            masterKey,
            userId: runtime.last_heartbeat_by || "autopilot",
          }).catch((err) =>
            opsLog({
              level: "warn",
              scope: "autopilot",
              message: "idle inventory sweep failed",
              meta: {
                err: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        } catch (err) {
          opsLog({
            level: "warn",
            scope: "autopilot",
            message: "idle inventory sweep setup failed",
            meta: {
              err: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
    }

    // AP5: mid-flight edge abort (even if mode left armed mid-round)
    // + autopilot auto-confirm withdraw (no human gate mid-round)
    if (masterKey && mode !== "off") {
      try {
        const procs = await listProcesses(redis);
        await maybeAutoAbortEdgeGone({
          db,
          redis,
          masterKey,
          settings,
          processes: procs,
        });
        const { pumpAutopilotWithdrawConfirms } = await import("./rounds.js");
        await pumpAutopilotWithdrawConfirms(db, redis, masterKey);
      } catch (err) {
        opsLog({
          level: "warn",
          scope: "autopilot",
          message: "auto-abort check failed",
          meta: {
            err: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }

    // Armed stays until operator → Advise/Off/Halt (or burn circuit).
    // No idle/heartbeat auto-disarm — overnight without an open UI tab is OK.
    if (mode === "armed" && runtime.armed_at == null) {
      runtime.armed_at = (await loadArmedAt(redis)) ?? Date.now();
      await persistArmedAt(redis, runtime.armed_at);
    }

    if (mode === "off" || mode === "halt") {
      runtime.candidates = [];
      runtime.armable_n = 0;
      runtime.last_tick_at = Date.now();
      runtime.error = null;
      if (mode === "halt") {
        await cancelAllVetoPending(redis);
      }
      await redis.set(
        "autopilot:runtime",
        JSON.stringify({
          mode,
          last_tick_at: runtime.last_tick_at,
          armable_n: 0,
          candidates: [],
          halt_reason: runtime.halt_reason,
        }),
      );
      return;
    }

    // Burn circuit may flip Armed/Advise → Halt mid-tick
    if (await maybeTriggerBurnHalt(db, redis, settings, runtime.last_heartbeat_by)) {
      mode = "halt";
      runtime.mode = mode;
      const hi = await getHaltInfo(redis);
      runtime.halt_reason = hi?.reason ?? "burn";
      runtime.candidates = [];
      runtime.armable_n = 0;
      runtime.last_tick_at = Date.now();
      return;
    }

    const policy = parseAutopilotPolicy(settings.get("autopilot_policy"));
    // Operator shell can tune aes/min_net live — do not overwrite each tick.
    let minNet = numSetting(
      settings,
      "autopilot_min_net_pct",
      policy === "learning" ? 1.0 : 0.15,
    );
    let aesMin = numSetting(
      settings,
      "autopilot_aes_min_score",
      policy === "learning" ? 50 : 70,
    );
    const requireProvenWd = boolSetting(
      settings,
      "autopilot_require_proven_withdraw",
      true,
    );
    /** Earn rail gate: only arm when hist withdraw p50 ≤ this (0 = off). */
    const maxTransferP50Ms = Math.max(
      0,
      numSetting(
        settings,
        "autopilot_max_transfer_p50_ms",
        policy === "learning" ? 60_000 : 0,
      ),
    );
    const assetSoftBan = new Set(
      stringListSetting(
        settings,
        "autopilot_asset_soft_ban",
        policy === "learning" ? DEFAULT_LEARNING_ASSET_SOFT_BAN : [],
      ),
    );
    const { loadProvenWithdrawRouteKeys, provenRouteKey } = await import(
      "./withdrawAllowlist.js"
    );
    const provenWd = requireProvenWd
      ? await loadProvenWithdrawRouteKeys(db)
      : null;
    const minSamples = numSetting(
      settings,
      "autopilot_min_samples",
      policy === "learning" ? 4 : 8,
    );
    const routeMaxFee = numSetting(
      settings,
      "route_max_fee_usdt",
      DEFAULT_ROUTE_MAX_FEE_USDT,
    );
    const maxDaily = numSetting(settings, "max_daily_notional_usdt", 1000);
    // Leave headroom so veto gate (amount + feeBuf ≤ free) can pass.
    const feeBufForSize = Math.max(
      0,
      numSetting(settings, "autopilot_fee_buffer_usdt", 2),
    );
    /** Fraction of buy-venue free USDT per round — scales to large books; leaves room for concurrent. */
    const sizeFracCash = Math.min(
      1,
      Math.max(
        0.2,
        numSetting(settings, "autopilot_size_frac_cash", 0.55),
      ),
    );
    /** Anti-flash / survival floor before arm.
     * Earn density: sticky45 + min_net≥1.0 + rail≲60s (volume over 88%-club rarity). */
    const minEpisodeAgeMs = Math.max(
      0,
      numSetting(
        settings,
        "autopilot_min_episode_age_ms",
        policy === "learning" ? 45_000 : 90_000,
      ),
    );

    const champion = loadChampionConfig(settings);
    const regimeSt = champion.enabled ? await loadRegimeState(redis) : null;
    const dual =
      champion.enabled && regimeSt
        ? bookThresholds(
            champion,
            regimeSt.min_net,
            regimeSt.sticky_s,
            regimeSt.regime,
          )
        : null;
    if (dual) {
      // Board / AES baseline = Careful floor (Risky evaluated as gap-fill below).
      minNet = dual.carefulNeed;
    }
    runtime.champion = champion.enabled
      ? {
          enabled: true,
          stage: champion.stage,
          careful_need: dual?.carefulNeed ?? champion.carefulFloorNet,
          risky_need: dual?.riskyNeed ?? null,
        }
      : { enabled: false, stage: champion.stage, careful_need: minNet, risky_need: null };
    runtime.regime = regimeSt ? toRegimePublic(regimeSt) : null;

    const lookbackShortMs = numSetting(
      settings,
      "autopilot_lookback_short_ms",
      43_200_000,
    );
    const lookbackLongMs = numSetting(
      settings,
      "autopilot_lookback_long_ms",
      1_209_600_000,
    );
    const statsCacheKey = `${lookbackShortMs}:${lookbackLongMs}:${minSamples}`;
    const loadStats = async () => {
      const hit = statsBundleCache;
      if (
        hit &&
        hit.key === statsCacheKey &&
        Date.now() - hit.at < STATS_CACHE_MS
      ) {
        return hit.value;
      }
      const value = await loadAutopilotStatsBundle(db, {
        lookbackShortMs,
        lookbackLongMs,
        minSamples,
      });
      statsBundleCache = { at: Date.now(), key: statsCacheKey, value };
      return value;
    };

    const [spreads, bals, usdtWallets, stats, fees, dailyUsed] =
      await Promise.all([
        readSpreads(redis),
        readBalances(redis),
        readUsdtWallets(redis),
        loadStats(),
        loadFees(redis),
        dailyGuidedNotionalUsed(db),
      ]);
    const dailyRemaining = Math.max(0, maxDaily - dailyUsed);

    const bookPairs: Array<{ exchange: ExchangeId; symbol: string }> = [];
    const walletPairs: Array<{ exchange: ExchangeId; asset: string }> = [];
    for (const s of spreads) {
      const buy = s.buy_exchange as ExchangeId;
      const sell = s.sell_exchange as ExchangeId;
      if (!LIVE_EX.has(buy) || !LIVE_EX.has(sell)) continue;
      bookPairs.push({ exchange: buy, symbol: s.symbol });
      bookPairs.push({ exchange: sell, symbol: s.symbol });
      const asset = tokenBaseFromSymbol(s.symbol);
      walletPairs.push({ exchange: buy, asset });
      walletPairs.push({ exchange: sell, asset });
    }
    const [booksByKey, walletsByKey] = await Promise.all([
      loadBooksMap(redis, bookPairs),
      loadWalletsMap(redis, walletPairs),
    ]);

    // Inventory / sink: total free equity in USDT terms.
    const freeByExchange: Partial<Record<string, number>> = {};
    // Buy sizing / affordability: cash USDT only (OKX market buy is quote_ccy).
    // Using free_usdt inflated by dust alts makes the quote look affordable
    // when cash USDT on the venue is smaller, and the market buy is rejected.
    const freeUsdtCashByExchange: Partial<Record<string, number>> = {};
    for (const ex of EXCHANGE_IDS) {
      freeByExchange[ex] = bals?.exchanges?.[ex]?.free_usdt ?? 0;
      const usdtRow = bals?.exchanges?.[ex]?.assets?.find(
        (a) => a.asset.toUpperCase() === "USDT",
      );
      freeUsdtCashByExchange[ex] = Math.max(0, Number(usdtRow?.free) || 0);
    }

    const candidates: AutopilotCandidateView[] = [];
    /** Cap deposit-address fetches per tick (rate limits) for pending whitelist. */
    let pendingWhitelistFetches = 0;

    for (const s of spreads) {
      const asset = tokenBaseFromSymbol(s.symbol);
      const buy = s.buy_exchange as ExchangeId;
      const sell = s.sell_exchange as ExchangeId;
      if (!LIVE_EX.has(buy) || !LIVE_EX.has(sell)) continue;
      const buyFree = freeUsdtCashByExchange[buy] ?? 0;
      // cash USDT − dust − feeBuf so create/start gates (amount+feeBuf) fit on venue.
      // +1 USDT slack: OKX cash≈equity often cancels veto at amount+feeBuf edge.
      const balanceCap = Math.max(0, buyFree - 1.5 - feeBufForSize);
      // Size like guided preview: depth ∩ free on buy. No smoke_$50 rail —
      // daily remaining is the only soft budget ceiling.
      const railCap = Math.max(dailyRemaining, balanceCap);

      const buyBook = booksByKey.get(`${buy}|${s.symbol}`) ?? null;
      const sellBook = booksByKey.get(`${sell}|${s.symbol}`) ?? null;

      let amount = 0;
      if (buyBook && sellBook) {
        // Provisional wd fee for sizing: use board notional hint then refine
        const probeAmt = Math.min(
          balanceCap,
          Number(s.notional_usdt) || balanceCap || 100,
        );
        const buyWalletProbe = walletsByKey.get(`${buy}|${asset}`);
        const sellWalletProbe = walletsByKey.get(`${sell}|${asset}`);
        const transferProbe = pickTransferRoute({
          asset,
          buyExchange: buy,
          sellExchange: sell,
          buyWallet: buyWalletProbe,
          sellWallet: sellWalletProbe,
          priceUsdt: s.buy_vwap,
          notionalUsdt: Math.max(probeAmt, 25),
          maxFeeUsdt: routeMaxFee,
        });
        const sug = suggestRoundAmountUsdt({
          buyAsks: buyBook.asks,
          sellBids: sellBook.bids,
          buyFee: fees.taker[buy],
          sellFee: fees.taker[sell],
          withdrawFeeUsdt: transferProbe.ok ? transferProbe.fee_usdt : null,
          withdrawPct: transferProbe.ok ? 0 : fees.withdraw_pct,
          minNetPct: Math.max(0, minNet),
          balanceCapUsdt: balanceCap,
          railCapUsdt: railCap,
        });
        amount = sug.amount_usdt;
      }
      if (!(amount > 0)) {
        // Fallback: board reference size capped by free
        amount = Math.min(Number(s.notional_usdt) || 0, balanceCap);
      }
      // Scale with venue cash (not a fixed $50 rail) — headroom for feeBuf + N concurrent.
      amount = Math.min(amount, balanceCap * sizeFracCash);
      if (dual) {
        // Provisional Careful size (Risky may override later if gap-fill).
        const cAmt = clampBookAmount(champion, "careful", amount);
        amount = cAmt > 0 ? cAmt : amount;
      }
      // Tiny size: still show on board so «рынок молчит» ≠ баг.
      if (!(amount >= 5)) {
        candidates.push({
          spread_id: s.id,
          symbol: s.symbol,
          buy_exchange: buy,
          sell_exchange: sell,
          network: null,
          amount_usdt: amount,
          all_in_net_pct: Number(s.net_pct) || 0,
          all_in_net_usdt: 0,
          aes_score: 0,
          armable: false,
          reasons: ["мало размера / баланс"],
          inventory_sink_score: 0,
          survival_gap_ms: null,
          policy,
        });
        continue;
      }

      const buyWallet = walletsByKey.get(`${buy}|${asset}`);
      const sellWallet = walletsByKey.get(`${sell}|${asset}`);

      const transfer = pickTransferRoute({
        asset,
        buyExchange: buy,
        sellExchange: sell,
        buyWallet,
        sellWallet,
        priceUsdt: s.buy_vwap,
        notionalUsdt: amount,
        maxFeeUsdt: routeMaxFee,
      });

      const feeAdj = applyWithdrawFeeToSpread({
        netPct: s.net_pct,
        feesPct: s.fees_pct,
        notionalUsdt: amount,
        withdrawFeeUsdt: transfer.ok ? transfer.fee_usdt : null,
      });
      const invEst = estimateBoardRebalanceFee({
        buyExchange: buy,
        notionalUsdt: amount,
        freeByExchange,
        usdtWallets,
      });
      const invAdj = applyBoardInventoryToNet({
        netPct: feeAdj.net_pct,
        feesPct: feeAdj.fees_pct,
        notionalUsdt: amount,
        estimate: invEst,
      });

      // Learning: arm on board−wd fee (matches episode peaks better).
      // Strict: full inventory/rebal all-in.
      const edgePct =
        policy === "learning" ? feeAdj.net_pct : invAdj.net_pct;
      const allInPct = edgePct;
      const network = transfer.ok ? (transfer.network ?? null) : null;

      const routeStats = stats.resolve({
        asset,
        buy,
        sell,
        network,
      });

      const liveAgeMs =
        typeof s.first_seen_at === "number" && s.first_seen_at > 0
          ? Date.now() - s.first_seen_at
          : null;

      const pk =
        network != null ? provenRouteKey(asset, buy, sell, network) : null;
      // KuCoin/Bitunix/CoinW: no withdrawal address whitelist — first rail not blocked by proven.
      const routeProven =
        buy === "kucoin" ||
        buy === "bitunix" ||
        buy === "coinw" ||
        Boolean(provenWd && pk && provenWd.has(pk));

      const scoreAes = (needPct: number, amt: number) =>
        scoreAutopilotAes({
          allInNetPct: allInPct,
          allInNetUsdt: (allInPct / 100) * amt,
          amountUsdt: amt,
          minNetPct: Math.max(0, needPct),
          aesMinScore: aesMin,
          minTransferSamples: minSamples,
          buyExchange: buy,
          sellExchange: sell,
          freeByExchange,
          stats: routeStats,
          thin: Boolean(s.thin),
          routeOk: transfer.ok,
          policy,
          liveEpisodeAgeMs: liveAgeMs,
          cexWithdrawProven: routeProven,
        });

      let aes = scoreAes(minNet, amount);
      const cdKey = routeCooldownKey(asset, buy, sell);
      const onCd = await isRouteOnCooldown(redis, cdKey);
      const reasons: string[] = [...aes.reasons];
      if (onCd) reasons.push("route_cooldown");
      // Surface closed route even when all-in ≤ 0 (AES returns early).
      if (!transfer.ok && !reasons.some((r) => /маршрут|сеть|route/i.test(r))) {
        reasons.unshift("маршрут/сеть не готова");
      }

      const applyCommonGates = (
        ok: boolean,
        stickyMs: number,
        rs: string[],
      ): boolean => {
        let armable = ok && !onCd;
        if (
          armable &&
          stickyMs > 0 &&
          (liveAgeMs == null || liveAgeMs < stickyMs)
        ) {
          armable = false;
          rs.unshift(
            `эпизод младше ${Math.round(stickyMs / 1000)}с (ждём липкость)`,
          );
        }
        if (armable && assetSoftBan.has(asset.toUpperCase())) {
          armable = false;
          rs.unshift(`актив в soft-ban (короткая жизнь эпизодов)`);
        }
        if (armable && maxTransferP50Ms > 0) {
          const xferP50 = routeStats.transfer_p50_ms;
          const xferN = routeStats.transfer_n ?? 0;
          if (
            xferP50 == null ||
            !(xferP50 > 0) ||
            xferN < Math.max(1, minSamples)
          ) {
            armable = false;
            rs.unshift(
              `мало замеров вывода (n=${xferN}, нужно ≥${Math.max(1, minSamples)} для rail-gate)`,
            );
          } else if (xferP50 > maxTransferP50Ms) {
            armable = false;
            rs.unshift(
              `rail медленный: transfer p50 ${Math.round(xferP50 / 1000)}с > ${Math.round(maxTransferP50Ms / 1000)}с`,
            );
          }
        }
        if (armable && provenWd && !routeProven) {
          armable = false;
          rs.unshift(
            "CEX whitelist не подтверждён (нужен успешный вывод)",
          );
        }
        return armable;
      };

      let book: ChampionBook | null = null;
      let bookNeed: number | null = null;
      let bookSticky: number | null = null;
      let armable = false;

      if (dual) {
        const carefulRs = [...reasons];
        const carefulAes = scoreAes(dual.carefulNeed, amount);
        const carefulOk = applyCommonGates(
          carefulAes.armable,
          dual.carefulStickyMs,
          carefulRs,
        );
        if (carefulOk && allInPct + 1e-9 >= dual.carefulNeed) {
          armable = true;
          book = "careful";
          bookNeed = dual.carefulNeed;
          bookSticky = dual.carefulStickyMs;
          aes = carefulAes;
          reasons.length = 0;
          reasons.push(...carefulRs);
        } else if (dual.riskyNeed != null) {
          const rawForRisky = Math.min(
            Number(s.notional_usdt) || amount,
            balanceCap * sizeFracCash,
          );
          // Re-suggest at risky floor when depth stage — else fixed.
          let riskyAmt = clampBookAmount(
            champion,
            "risky",
            stageUsesDepth(champion.stage)
              ? Math.max(rawForRisky, amount)
              : champion.riskyFixed,
          );
          if (!(riskyAmt >= 5) && !stageUsesDepth(champion.stage)) {
            riskyAmt = champion.riskyFixed;
          }
          const riskyRs = [...reasons];
          if (carefulOk === false) {
            /* gap: Careful did not clear — Risky may */
          } else {
            // Shouldn't reach: carefulOk true handled above
          }
          const riskyAes = scoreAes(dual.riskyNeed, riskyAmt);
          // Gap-fill: only when Careful itself is not armable
          const gap = !carefulOk;
          let riskyOk =
            gap &&
            applyCommonGates(riskyAes.armable, dual.riskyStickyMs, riskyRs) &&
            allInPct + 1e-9 >= dual.riskyNeed;
          if (riskyOk && dual.toxic) {
            riskyOk = false;
            riskyRs.unshift("Risky sit-out (Toxic)");
          }
          if (riskyOk && riskyAmt >= 5) {
            armable = true;
            book = "risky";
            bookNeed = dual.riskyNeed;
            bookSticky = dual.riskyStickyMs;
            amount = riskyAmt;
            aes = riskyAes;
            reasons.length = 0;
            reasons.push(...riskyRs);
          } else {
            reasons.length = 0;
            reasons.push(...carefulRs);
            if (dual.riskyNeed != null && gap) {
              for (const r of riskyRs) {
                if (!reasons.includes(r)) reasons.push(r);
              }
            }
            book = null;
            bookNeed = dual.carefulNeed;
            bookSticky = dual.carefulStickyMs;
          }
        } else {
          reasons.length = 0;
          reasons.push(...carefulRs);
          if (dual.toxic) reasons.unshift("Risky sit-out (Toxic)");
          bookNeed = dual.carefulNeed;
          bookSticky = dual.carefulStickyMs;
        }
      } else {
        armable = applyCommonGates(aes.armable, minEpisodeAgeMs, reasons);
      }

      // Learning: enqueue dest deposit into allowlist when proven blocks.
      if (
        !armable &&
        provenWd &&
        !routeProven &&
        policy === "learning" &&
        masterKey &&
        network &&
        transfer.ok &&
        pendingWhitelistFetches < 2 &&
        reasons.some((r) => /whitelist|подтвержд/i.test(r))
      ) {
        pendingWhitelistFetches += 1;
        try {
          const { walletGetDepositAddress } = await import("./wallet/index.js");
          const { ensureWithdrawAllowlist } = await import(
            "./withdrawAllowlist.js"
          );
          const dep = await walletGetDepositAddress(
            db,
            masterKey,
            sell,
            asset,
            network,
          );
          await ensureWithdrawAllowlist(db, {
            source: buy,
            dest: sell,
            asset,
            network,
            destAddress: dep.address,
            destTag: dep.tag,
            note: null,
          });
        } catch {
          /* deposit fetch / upsert non-fatal */
        }
      }

      if (regimeSt && transfer.ok && !Boolean(s.thin)) {
        ingestLiveProbe(regimeSt, {
          now: Date.now(),
          netPct: allInPct,
          liveAgeMs,
          probeStickyMs: champion.bgProbeStickyMs,
          survivalGapMs: aes.survival_gap_ms,
        });
      }

      // Board shows tracked pairs even when quiet / negative (operator confidence).
      candidates.push({
        spread_id: s.id,
        symbol: s.symbol,
        buy_exchange: buy,
        sell_exchange: sell,
        network,
        amount_usdt: amount,
        all_in_net_pct: allInPct,
        all_in_net_usdt: (allInPct / 100) * amount,
        aes_score: aes.score,
        armable,
        reasons,
        inventory_sink_score: aes.inventory_sink_score,
        survival_gap_ms: aes.survival_gap_ms,
        policy,
        book,
        book_need_pct: bookNeed,
        book_sticky_ms: bookSticky,
        regime: dual?.regime ?? null,
      });
    }

    if (regimeSt) {
      stepRegime(regimeSt, Date.now(), champion.bgWindowMin);
      await saveRegimeState(redis, regimeSt);
      runtime.regime = toRegimePublic(regimeSt);
    }

    candidates.sort((a, b) => {
      if (a.armable !== b.armable) return a.armable ? -1 : 1;
      if (b.all_in_net_pct !== a.all_in_net_pct) {
        return b.all_in_net_pct - a.all_in_net_pct;
      }
      return b.aes_score - a.aes_score;
    });
    // Board «Все» = scored top (not full mesh). Keep wide enough that quiet
    // markets still show venue/route diversity (~parser publishes ≤800).
    const BOARD_CANDIDATES_MAX = 200;
    const top = candidates.slice(0, BOARD_CANDIDATES_MAX);
    runtime.candidates = top;
    runtime.armable_n = top.filter((c) => c.armable).length;
    runtime.last_tick_at = Date.now();
    runtime.error = null;

    await redis.set(
      "autopilot:runtime",
      JSON.stringify({
        mode,
        policy,
        last_tick_at: runtime.last_tick_at,
        armable_n: runtime.armable_n,
        candidates: top,
      }),
      "EX",
      120,
    );

    // Skip-log: near-miss / blocked after positive all-in (throttled per spread)
    for (const c of top) {
      if (c.armable || !(c.all_in_net_usdt > 0)) continue;
      const reason = classifySkipReason(c.reasons, {
        thin: c.reasons.some((r) => /thin|тонк/i.test(r)),
      });
      await appendSkipLog(redis, {
        ts: Date.now(),
        spread_id: c.spread_id,
        symbol: c.symbol,
        reason,
        aes: c.aes_score,
        net_pct: c.all_in_net_pct,
        amount: c.amount_usdt,
      });
    }
    if (runtime.armable_n > 0) {
      const a = top.find((c) => c.armable);
      if (a) {
        const asset = a.symbol.split("/")[0] ?? a.symbol;
        const bookBit = a.book ? ` · ${a.book}` : "";
        const regBit =
          dual?.regime && dual.regime !== "warmup" ? ` · ${dual.regime}` : "";
        await setLastEvent(
          redis,
          `armable · ${asset}${bookBit}${regBit} · AES ${Math.round(a.aes_score)}`,
        );
      }
    } else if (mode === "armed" || mode === "advise") {
      const topSkip = top.find((c) => c.all_in_net_usdt > 0);
      if (!topSkip) {
        await setLastEvent(
          redis,
          mode === "armed" ? "armed · waiting edge" : "advise · waiting edge",
        );
      }
    }

    // Shadow: log top armable (or best positive) once per tick
    const shadow = top.filter((c) => c.armable).slice(0, 3);
    if (shadow.length === 0 && top[0] && top[0].all_in_net_usdt > 0) {
      shadow.push(top[0]);
    }
    const nowMs = Date.now();
    for (const c of shadow) {
      const prev = shadowThrottle.get(c.spread_id) ?? 0;
      if (nowMs - prev < SHADOW_TTL_MS) continue;
      shadowThrottle.set(c.spread_id, nowMs);
      await db.query(
        `INSERT INTO autopilot_shadow_log
           (kind, mode, spread_id, symbol, buy_exchange, sell_exchange, network,
            all_in_net_pct, all_in_net_usdt, amount_usdt, aes_score, armable,
            reasons_json, meta_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb)`,
        [
          c.armable ? "shadow_arm" : "advise_top",
          mode,
          c.spread_id,
          c.symbol,
          c.buy_exchange,
          c.sell_exchange,
          c.network,
          c.all_in_net_pct,
          c.all_in_net_usdt,
          c.amount_usdt,
          c.aes_score,
          c.armable,
          JSON.stringify(c.reasons),
          JSON.stringify({
            inventory_sink_score: c.inventory_sink_score,
            survival_gap_ms: c.survival_gap_ms,
            all_in_source:
              policy === "learning" ? "board_minus_wd_fee" : "board_plus_rebal",
            auto_start: false,
            learning: policy === "learning",
            policy,
            book: c.book ?? null,
            regime: c.regime ?? null,
            book_need_pct: c.book_need_pct ?? null,
            size_stage: champion.stage,
          }),
        ],
      );
    }
    // prune throttle map
    for (const [id, at] of shadowThrottle) {
      if (nowMs - at > SHADOW_TTL_MS * 3) shadowThrottle.delete(id);
    }

    // AP4/AP6: Armed veto + auto-start (N concurrent + reservation)
    // Cutover: MIDAS 2.0 is primary — do not auto-start v0.9 guided rounds.
    // Rollback: set midas2_cutover=false, then arm v0.9 as before.
    const midas2Cutover = boolSetting(settings, "midas2_cutover", false);
    if (mode === "armed" && masterKey && midas2Cutover) {
      if (nowMs - (shadowThrottle.get("__cutover_skip__") ?? 0) > 60_000) {
        shadowThrottle.set("__cutover_skip__", nowMs);
        opsLog({
          scope: "autopilot",
          message: "v0.9 armed starts skipped · midas2_cutover",
          meta: { mode },
        });
      }
    } else if (mode === "armed" && masterKey) {
      const vetoMs = Math.max(
        0,
        numSetting(settings, "autopilot_veto_ms", 0),
      );
      const maxConc = Math.max(
        1,
        Math.min(12, numSetting(settings, "autopilot_max_concurrent", 2)),
      );
      const feeBuf = numSetting(settings, "autopilot_fee_buffer_usdt", 2);
      const explorePct = Math.max(
        0,
        Math.min(30, numSetting(settings, "autopilot_exploration_pct", 0)),
      );
      const procs = await listProcesses(redis);
      const reserved = await computeReservedUsdt(redis, feeBuf, procs);
      const activeN = await countActiveGuided(redis);
      let veto = await findVetoPending(redis);

      // Expire / start
      if (veto?.veto_deadline_at != null && nowMs >= veto.veto_deadline_at) {
        const still = top.find(
          (c) => c.spread_id === veto!.spread_id && c.armable,
        );
        const buyFree = freeUsdtCashByExchange[veto.buy_exchange] ?? 0;
        // Reservation already includes this veto's amount — compare free vs reserved.
        const avail = availableUsdt(buyFree, reserved[veto.buy_exchange]);
        // When starting, this veto's reservation counts; need free ≥ amount (avail+own).
        const need = veto.amount_usdt + feeBuf;
        const okBudget = buyFree + 1e-9 >= need;
        if (!still || !okBudget) {
          await cancelAllVetoPending(redis);
          opsLog({
            scope: "autopilot",
            message: "veto auto-cancel · not armable/budget",
            meta: {
              process_id: veto.id,
              still: Boolean(still),
              avail,
              need,
            },
          });
        } else {
          const started = await executeVetoStart({
            db,
            redis,
            masterKey,
            processId: veto.id,
          });
          opsLog({
            scope: "autopilot",
            message: started.ok ? "veto auto-start ok" : "veto auto-start fail",
            meta: { process_id: veto.id, ...started },
          });
        }
        veto = await findVetoPending(redis);
      }

      // Create new veto if capacity (AP6: may already have other guided rounds)
      const userId = runtime.last_heartbeat_by;
      const riskyHalted =
        dual != null ? await isRiskyLocalHalt(redis) : false;
      const depNow = dual != null ? deployedUsdt(procs) : 0;
      if (!veto && activeN < maxConc && userId) {
        const preferCareful = dual != null;
        const armable = top.filter((c) => {
          if (!c.armable || !(c.all_in_net_usdt > 0)) return false;
          if (
            hasDuplicateRoute(
              procs,
              c.symbol,
              c.buy_exchange,
              c.sell_exchange,
            )
          ) {
            return false;
          }
          const asset = (c.symbol.split("/")[0] ?? c.symbol).toUpperCase();
          const book = (c.book ?? "careful") as ChampionBook;
          if (dual && champion.assetLock && hasAssetLock(procs, asset)) {
            return false;
          }
          if (
            dual &&
            book === "risky" &&
            champion.exchMutex &&
            hasVenueMutex(procs, c.buy_exchange, c.sell_exchange)
          ) {
            return false;
          }
          if (dual && book === "risky") {
            if (riskyHalted || dual.toxic) return false;
            if (countRiskySlots(procs) >= maxRiskySlots(champion)) return false;
          }
          if (
            dual &&
            champion.deployCapUsdt > 0 &&
            depNow + c.amount_usdt > champion.deployCapUsdt + 1e-9
          ) {
            return false;
          }
          const free = freeUsdtCashByExchange[c.buy_exchange] ?? 0;
          const avail = availableUsdt(free, reserved[c.buy_exchange]);
          // amount already sized with feeBuf headroom; still require amount+feeBuf ≤ avail.
          return avail + 1e-9 >= c.amount_usdt + feeBuf;
        });

        // Dual: prefer Careful over Risky when both armable this tick.
        armable.sort((a, b) => {
          if (preferCareful) {
            const ab = a.book === "risky" ? 1 : 0;
            const bb = b.book === "risky" ? 1 : 0;
            if (ab !== bb) return ab - bb;
          }
          return b.all_in_net_pct - a.all_in_net_pct;
        });

        // Exploration: occasionally pick outside top-1 among armable
        let pick = armable[0];
        if (armable.length > 1 && Math.random() * 100 < explorePct) {
          const idx = 1 + Math.floor(Math.random() * Math.min(3, armable.length - 1));
          pick = armable[idx] ?? armable[0];
        }

        if (pick) {
          const proc = createVetoProcess({
            userId,
            spreadId: pick.spread_id,
            symbol: pick.symbol,
            buy: pick.buy_exchange,
            sell: pick.sell_exchange,
            network: pick.network,
            amountUsdt: pick.amount_usdt,
            aesScore: pick.aes_score,
            reasons: pick.reasons,
            vetoMs,
          });
          proc.meta = {
            ...(proc.meta ?? {}),
            policy,
            learning: policy === "learning",
            amount_source: dual
              ? `champion_${champion.stage}_${pick.book ?? "careful"}`
              : "suggest_round_amount",
            book: pick.book ?? "careful",
            regime: pick.regime ?? dual?.regime ?? null,
            book_need_pct: pick.book_need_pct ?? null,
            book_sticky_ms: pick.book_sticky_ms ?? null,
            size_stage: champion.stage,
          };
          await saveProcess(redis, proc);
          await computeReservedUsdt(redis, feeBuf);
          await audit(db, userId, "autopilot_veto_armed", {
            process_id: proc.id,
            policy,
            learning: policy === "learning",
            amount_usdt: pick.amount_usdt,
            spread_id: pick.spread_id,
            symbol: pick.symbol,
            aes_score: pick.aes_score,
            all_in_net_pct: pick.all_in_net_pct,
            veto_ms: vetoMs,
            reserved,
            concurrent: activeN + 1,
            max_concurrent: maxConc,
            fee_buffer_usdt: feeBuf,
            book: pick.book ?? "careful",
            regime: pick.regime ?? null,
            size_stage: champion.stage,
          });
          // E0: veto_ms=0 → start on same tick (no 2s drift before buy).
          if (vetoMs <= 0) {
            const started = await executeVetoStart({
              db,
              redis,
              masterKey,
              processId: proc.id,
            });
            opsLog({
              scope: "autopilot",
              message: started.ok
                ? "veto immediate-start ok"
                : "veto immediate-start fail",
              meta: { process_id: proc.id, veto_ms: vetoMs, ...started },
            });
          }
        } else if (
          top.some((c) => c.armable && c.all_in_net_usdt > 0) &&
          nowMs - lastVetoSkipLogAt > 60_000
        ) {
          // Near-miss observability: AES ok but budget/route blocked veto.
          lastVetoSkipLogAt = nowMs;
          const sample = top.find((c) => c.armable && c.all_in_net_usdt > 0)!;
          const free = freeUsdtCashByExchange[sample.buy_exchange] ?? 0;
          const avail = availableUsdt(free, reserved[sample.buy_exchange]);
          const dup = hasDuplicateRoute(
            procs,
            sample.symbol,
            sample.buy_exchange,
            sample.sell_exchange,
          );
          const cashBlocked = avail + 1e-9 < sample.amount_usdt + feeBuf;
          await appendSkipLog(redis, {
            ts: nowMs,
            spread_id: sample.spread_id,
            symbol: sample.symbol,
            reason: classifySkipReason(sample.reasons, {
              duplicate: dup,
              cash: cashBlocked,
              capacity: activeN >= maxConc,
            }),
            aes: sample.aes_score,
            net_pct: sample.all_in_net_pct,
            amount: sample.amount_usdt,
          });
          opsLog({
            scope: "autopilot",
            message: "veto skipped · budget/route",
            meta: {
              sample_symbol: sample.symbol,
              sample_buy: sample.buy_exchange,
              amount_usdt: sample.amount_usdt,
              need: sample.amount_usdt + feeBuf,
              free,
              avail,
              fee_buffer_usdt: feeBuf,
            },
          });
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    runtime.error = msg.slice(0, 240);
    opsLog({
      level: "warn",
      scope: "autopilot",
      message: "tick failed",
      meta: { err: msg.slice(0, 200) },
    });
  } finally {
    ticking = false;
  }
}

export function startAutopilotTicker(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  intervalMs = 5_000,
): void {
  if (tickTimer) return;
  void (async () => {
    try {
      const settings = await loadSettingsMap(db);
      runtime.mode = parseAutopilotMode(settings.get("autopilot_mode"));
      runtime.armed_at = await loadArmedAt(redis);
      if (runtime.mode === "armed" && runtime.armed_at == null) {
        runtime.armed_at = Date.now();
        await persistArmedAt(redis, runtime.armed_at);
      }
      if (runtime.mode !== "armed" && runtime.armed_at != null) {
        runtime.armed_at = null;
        await persistArmedAt(redis, null);
      }
      const { hydrateProcessesFromDb } = await import("./autopilotProcesses.js");
      await hydrateProcessesFromDb(db, redis);
    } catch {
      /* ignore */
    }
  })();
  void runAutopilotTick(db, redis, masterKey);
  // 1s tick so veto 2s window is responsive (deadline checked every tick)
  tickTimer = setInterval(
    () => void runAutopilotTick(db, redis, masterKey),
    Math.max(1_000, Math.min(intervalMs, 2_000)),
  );
}
