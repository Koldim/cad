/**
 * MIDAS 2.0 stage 2.5 — float-risk controller.
 * Orthogonal to Legs: soft / hard / per-asset / trim / drip rebuild.
 * Default: observe-only (midas2_float_risk_execute=false). Soft halt auto-expires.
 * SHIP dump-aware: inv~40%, hard flatten floor 0 when execute=true.
 * Drip: bounce +5% from hard_low AND ≥48h — slow buy toward inv target (not minute scalp).
 */
import { randomUUID } from "node:crypto";
import { RedisKeys, type ExchangeId } from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import {
  MIDAS2_CORE4,
  MIDAS2_DEFAULT_ASSETS,
} from "./midas2Shadow.js";
import { clearMidas2Halt, enterMidas2Halt, getMidas2Halt } from "./legsHalt.js";
import { sellFreeAltOnExchange } from "./inventoryRecover.js";
import { makeClientOrderId, spotMarketBuy } from "./spot/index.js";
import { opsLog } from "./opsLog.js";

export type FloatRiskMode = "ok" | "soft" | "hard" | "trim" | "unknown";

export type FloatRiskPublic = {
  mode: FloatRiskMode;
  index: number | null;
  index_ret_pct: number | null;
  hwm_ret_pct: number | null;
  soft_halt_until: number | null;
  inv_frac_target: number;
  inv_frac_actual: number | null;
  assets_priced: number;
  assets_total: number;
  planned: string[];
  execute_enabled: boolean;
  last_tick_at: number | null;
  note: string;
};

type HistSample = {
  t: number;
  index: number;
  prices: Record<string, number>;
};

type FloatRiskState = {
  baseline: number | null;
  hwm: number | null;
  hard_low: number | null;
  hard_at: number | null;
  soft_halt_until: number | null;
  mode: FloatRiskMode;
  index: number | null;
  index_ret_pct: number | null;
  hwm_ret_pct: number | null;
  inv_frac_actual: number | null;
  prices: Record<string, number>;
  hist: HistSample[];
  planned: string[];
  last_tick_at: number | null;
  soft_armed: boolean;
  /** Last live sell wave (ms). */
  last_exec_at: number | null;
  last_exec_note: string | null;
  /** Last drip buy wave (ms). */
  last_drip_at: number | null;
};

const KEY_STATE = "midas2:float_risk:state";
const KEY_EXEC_LOCK = "midas2:float_risk:exec_lock";
const SOFT_DD = -0.06;
const SOFT_HWM_DD = -0.1;
const HARD_DD = -0.12;
const ASSET_CRASH_24H = -0.1;
const TRIM_INV = 0.55;
const SOFT_HALT_MS = 4 * 3600_000;
const HIST_MAX_MS = 26 * 3600_000;
const HIST_MAX_N = 400;
/** Min gap between live sell waves (hard/asset/trim). */
const EXEC_COOLDOWN_MS = 15 * 60_000;
const TRIM_MAX_CELLS_PER_TICK = 4;
/** Drip rebuild: bounce from hard_low + age (SHIP freeze). */
const DRIP_BOUNCE = 0.05;
const DRIP_MIN_AGE_MS = 48 * 3600_000;
const DRIP_INV_GAP = 0.03;
const DRIP_MAX_USDT_TICK = 100;
const DRIP_MAX_CELLS = 2;
const DRIP_MIN_BUY_USDT = 25;
const DRIP_COOLDOWN_MS = 30 * 60_000;
const INDEX_EXCHANGE: ExchangeId = "bybit";
const BANK_DEFAULT = 28_000;

const SOFT_HALT_PREFIX = "float soft";

function boolSetting(map: Map<string, unknown>, key: string, d: boolean): boolean {
  const v = map.get(key);
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return d;
}

function numSetting(map: Map<string, unknown>, key: string, d: number): number {
  const n = Number(map.get(key));
  return Number.isFinite(n) ? n : d;
}

function assetsFromSettings(map: Map<string, unknown>): string[] {
  const raw = map.get("midas2_assets");
  if (Array.isArray(raw)) {
    const a = raw.map((x) => String(x).toUpperCase()).filter(Boolean);
    if (a.length) return a;
  }
  return [...MIDAS2_DEFAULT_ASSETS];
}

function emptyState(): FloatRiskState {
  return {
    baseline: null,
    hwm: null,
    hard_low: null,
    hard_at: null,
    soft_halt_until: null,
    mode: "unknown",
    index: null,
    index_ret_pct: null,
    hwm_ret_pct: null,
    inv_frac_actual: null,
    prices: {},
    hist: [],
    planned: [],
    last_tick_at: null,
    soft_armed: false,
    last_exec_at: null,
    last_exec_note: null,
    last_drip_at: null,
  };
}

async function loadState(redis: Redis): Promise<FloatRiskState> {
  const raw = await redis.get(KEY_STATE);
  if (!raw) return emptyState();
  try {
    const j = JSON.parse(raw) as Partial<FloatRiskState>;
    return { ...emptyState(), ...j, hist: Array.isArray(j.hist) ? j.hist : [] };
  } catch {
    return emptyState();
  }
}

async function saveState(redis: Redis, st: FloatRiskState): Promise<void> {
  await redis.set(KEY_STATE, JSON.stringify(st));
}

function levelPx(level: unknown): number | null {
  if (Array.isArray(level)) {
    const n = Number(level[0]);
    return n > 0 ? n : null;
  }
  if (level && typeof level === "object") {
    const o = level as { price?: unknown; px?: unknown };
    const n = Number(o.price ?? o.px);
    return n > 0 ? n : null;
  }
  return null;
}

function midFromBookRaw(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as {
      bid?: number;
      ask?: number;
      bids?: unknown[];
      asks?: unknown[];
    };
    // Prefer top-of-book fields written by parser
    const topBid = Number(j.bid);
    const topAsk = Number(j.ask);
    if (topBid > 0 && topAsk > 0) return (topBid + topAsk) / 2;
    const bid = levelPx(j.bids?.[0]);
    const ask = levelPx(j.asks?.[0]);
    if (bid != null && ask != null) return (bid + ask) / 2;
    return null;
  } catch {
    return null;
  }
}

async function loadBybitMids(
  redis: Redis,
  assets: string[],
): Promise<Record<string, number>> {
  const keys = assets.map((a) =>
    RedisKeys.book(INDEX_EXCHANGE, `${a}/USDT`),
  );
  const raws = keys.length ? await redis.mget(...keys) : [];
  const out: Record<string, number> = {};
  for (let i = 0; i < assets.length; i++) {
    const mid = midFromBookRaw(raws[i] ?? null);
    if (mid != null) out[assets[i]!] = mid;
  }
  return out;
}

type BalRow = {
  asset?: string;
  usdt_value?: number;
  free?: number;
  total?: number;
};

type FloatCell = {
  exchange: ExchangeId;
  asset: string;
  usdt: number;
};

async function listFloatCells(
  redis: Redis,
  assets: string[],
): Promise<{ cash: number; inv: number; cells: FloatCell[] }> {
  const assetSet = new Set(assets.map((a) => a.toUpperCase()));
  const mids = await loadBybitMids(redis, assets);
  let cash = 0;
  let inv = 0;
  const cells: FloatCell[] = [];
  for (const venue of MIDAS2_CORE4) {
    const raw = await redis.get(`balances:${venue}`);
    if (!raw) continue;
    try {
      const j = JSON.parse(raw) as
        | BalRow[]
        | { balances?: BalRow[]; assets?: BalRow[] };
      const list = Array.isArray(j)
        ? j
        : Array.isArray(j.assets)
          ? j.assets
          : Array.isArray(j.balances)
            ? j.balances
            : [];
      for (const row of list) {
        const asset = String(row.asset ?? "").toUpperCase();
        if (!asset) continue;
        const eq = Number(row.usdt_value);
        const free = Number(row.free);
        const qty =
          Number.isFinite(free) && free > 0 ? free : Number(row.total) || 0;
        if (asset === "USDT") {
          const t = Number.isFinite(free)
            ? free
            : Number.isFinite(eq)
              ? eq
              : Number(row.total);
          if (Number.isFinite(t)) cash += t;
        } else if (assetSet.has(asset)) {
          let usdt = 0;
          if (Number.isFinite(eq) && eq >= 0.01) usdt = eq;
          else if (qty > 0 && mids[asset]) usdt = qty * mids[asset]!;
          if (usdt >= 5) {
            cells.push({ exchange: venue, asset, usdt });
            inv += usdt;
          } else if (usdt > 0) {
            inv += usdt;
          }
        }
      }
    } catch {
      /* skip */
    }
  }
  return { cash, inv, cells };
}

async function invFracActual(
  redis: Redis,
  assets: string[],
): Promise<number | null> {
  const { cash, inv } = await listFloatCells(redis, assets);
  const eq = cash + inv;
  if (eq < 1) return null;
  return inv / eq;
}

type VenueCashCell = {
  exchange: ExchangeId;
  asset: string;
  usdt: number;
  cash: number;
};

/** Per-venue USDT free + every CORE4 cell (incl. thin) for drip underweight. */
async function listVenueCashCells(
  redis: Redis,
  assets: string[],
): Promise<{ cells: VenueCashCell[]; cash: number; inv: number }> {
  const assetSet = new Set(assets.map((a) => a.toUpperCase()));
  const mids = await loadBybitMids(redis, assets);
  const cashByVenue = new Map<ExchangeId, number>();
  const invByVenueAsset = new Map<string, number>();
  let cash = 0;
  let inv = 0;

  for (const venue of MIDAS2_CORE4) {
    const raw = await redis.get(`balances:${venue}`);
    if (!raw) {
      cashByVenue.set(venue, 0);
      continue;
    }
    try {
      const j = JSON.parse(raw) as
        | BalRow[]
        | { balances?: BalRow[]; assets?: BalRow[] };
      const list = Array.isArray(j)
        ? j
        : Array.isArray(j.assets)
          ? j.assets
          : Array.isArray(j.balances)
            ? j.balances
            : [];
      let venueCash = 0;
      for (const row of list) {
        const asset = String(row.asset ?? "").toUpperCase();
        if (!asset) continue;
        const eq = Number(row.usdt_value);
        const free = Number(row.free);
        const qty =
          Number.isFinite(free) && free > 0 ? free : Number(row.total) || 0;
        if (asset === "USDT") {
          const t = Number.isFinite(free)
            ? free
            : Number.isFinite(eq)
              ? eq
              : Number(row.total);
          if (Number.isFinite(t) && t > 0) venueCash += t;
        } else if (assetSet.has(asset)) {
          let usdt = 0;
          if (Number.isFinite(eq) && eq >= 0) usdt = eq;
          else if (qty > 0 && mids[asset]) usdt = qty * mids[asset]!;
          invByVenueAsset.set(`${venue}:${asset}`, usdt);
          inv += usdt;
        }
      }
      cashByVenue.set(venue, venueCash);
      cash += venueCash;
    } catch {
      cashByVenue.set(venue, 0);
    }
  }

  const cells: VenueCashCell[] = [];
  for (const venue of MIDAS2_CORE4) {
    const venueCash = cashByVenue.get(venue) ?? 0;
    for (const asset of assets) {
      cells.push({
        exchange: venue,
        asset,
        usdt: invByVenueAsset.get(`${venue}:${asset}`) ?? 0,
        cash: venueCash,
      });
    }
  }
  return { cells, cash, inv };
}

function dripEligible(params: {
  st: FloatRiskState;
  index: number;
  indexRet: number | null;
  invFrac: number | null;
  invFracTarget: number;
  softActive: boolean;
  now: number;
}): { ok: boolean; note: string } {
  const { st, index, indexRet, invFrac, invFracTarget, softActive, now } =
    params;
  if (st.hard_at == null || st.hard_low == null || !(st.hard_low > 0)) {
    return { ok: false, note: "drip: no hard episode" };
  }
  if (softActive) return { ok: false, note: "drip: soft active" };
  if (indexRet != null && indexRet <= HARD_DD) {
    return { ok: false, note: "drip: still hard dd" };
  }
  const age = now - st.hard_at;
  if (age < DRIP_MIN_AGE_MS) {
    const leftH = Math.ceil((DRIP_MIN_AGE_MS - age) / 3600_000);
    return { ok: false, note: `drip: wait ${leftH}h (≥48h)` };
  }
  const need = st.hard_low * (1 + DRIP_BOUNCE);
  if (!(index >= need)) {
    return {
      ok: false,
      note: `drip: bounce need idx≥${need.toFixed(4)} (have ${index.toFixed(4)})`,
    };
  }
  if (invFrac == null) return { ok: false, note: "drip: inv unknown" };
  if (invFrac >= invFracTarget - DRIP_INV_GAP) {
    return {
      ok: false,
      note: `drip: inv ${pct(invFrac)} near target ${pct(invFracTarget)}`,
    };
  }
  if (st.last_drip_at != null && now - st.last_drip_at < DRIP_COOLDOWN_MS) {
    const left = Math.ceil(
      (DRIP_COOLDOWN_MS - (now - st.last_drip_at)) / 60_000,
    );
    return { ok: false, note: `drip cooldown ${left}m` };
  }
  return { ok: true, note: "drip ready" };
}

async function executeFloatRiskDrip(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  assets: string[];
  invFracTarget: number;
  bankUsdt: number;
  now: number;
  st: FloatRiskState;
}): Promise<string[]> {
  const {
    db,
    redis,
    masterKey,
    assets,
    invFracTarget,
    bankUsdt,
    now,
    st,
  } = params;
  const notes: string[] = [];
  const nCells = MIDAS2_CORE4.length * assets.length;
  const cellTarget =
    nCells > 0 ? (bankUsdt * invFracTarget) / nCells : 0;
  if (!(cellTarget >= DRIP_MIN_BUY_USDT)) {
    notes.push("drip: cell target too small");
    return notes;
  }

  const got = await redis.set(KEY_EXEC_LOCK, `drip:${now}`, "EX", 120, "NX");
  if (got !== "OK") {
    notes.push("drip: exec lock held");
    return notes;
  }

  try {
    const { cells } = await listVenueCashCells(redis, assets);
    const under = cells
      .map((c) => ({
        ...c,
        gap: Math.max(0, cellTarget - c.usdt),
      }))
      .filter((c) => c.gap >= DRIP_MIN_BUY_USDT && c.cash >= DRIP_MIN_BUY_USDT)
      .sort((a, b) => b.gap - a.gap);

    let spent = 0;
    let buys = 0;
    for (const cell of under) {
      if (buys >= DRIP_MAX_CELLS) break;
      if (spent >= DRIP_MAX_USDT_TICK) break;
      const room = DRIP_MAX_USDT_TICK - spent;
      const quote = Math.min(
        room,
        cell.gap,
        cell.cash * 0.95,
        cellTarget * 0.5,
      );
      if (!(quote >= DRIP_MIN_BUY_USDT)) continue;
      const symbol = `${cell.asset}/USDT`;
      const tradeId = randomUUID();
      try {
        const order = await spotMarketBuy(db, masterKey, cell.exchange, {
          symbol,
          quoteUsdt: quote,
          clientOrderId: makeClientOrderId(tradeId, "b"),
        });
        buys += 1;
        spent += quote;
        const qty = Number(order.filledQty) || 0;
        notes.push(
          `drip buy ${cell.exchange}:${cell.asset} ~$${quote.toFixed(0)} qty=${qty.toFixed(4)}`,
        );
      } catch (err) {
        notes.push(
          `drip fail ${cell.exchange}:${cell.asset}: ${
            err instanceof Error ? err.message : String(err)
          }`.slice(0, 120),
        );
      }
    }

    if (buys > 0) {
      st.last_drip_at = now;
      st.last_exec_note = notes.join("; ").slice(0, 240);
      opsLog({
        level: "info",
        scope: "midas2",
        message: "float-risk drip buys",
        meta: { buys, spent, notes },
      });
      const invAfter = await invFracActual(redis, assets);
      if (invAfter != null && invAfter >= invFracTarget - DRIP_INV_GAP) {
        st.hard_at = null;
        st.hard_low = null;
        notes.push(
          `drip episode clear · inv ${pct(invAfter)} ~ target ${pct(invFracTarget)}`,
        );
      }
    } else if (!notes.length) {
      notes.push("drip: no underweight cell with cash");
    }
  } finally {
    await redis.del(KEY_EXEC_LOCK);
  }

  return notes;
}

async function sellAssetAllVenues(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  asset: string;
}): Promise<{ sold_n: number; usdt: number }> {
  const { db, redis, masterKey, userId, asset } = params;
  let sold_n = 0;
  let usdt = 0;
  for (const exchange of MIDAS2_CORE4) {
    const r = await sellFreeAltOnExchange({
      db,
      redis,
      masterKey,
      userId,
      exchange,
      asset,
      minUsdt: 5,
      tag: "float_risk",
    });
    if (r.sold) {
      sold_n += 1;
      usdt += r.usdtApprox;
    }
  }
  return { sold_n, usdt };
}

async function executeFloatRiskSells(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  assets: string[];
  hard: boolean;
  crashAssets: string[];
  trim: boolean;
  now: number;
  st: FloatRiskState;
}): Promise<string[]> {
  const {
    db,
    redis,
    masterKey,
    userId,
    assets,
    hard,
    crashAssets,
    trim,
    now,
    st,
  } = params;
  const notes: string[] = [];

  if (st.last_exec_at != null && now - st.last_exec_at < EXEC_COOLDOWN_MS) {
    notes.push(
      `exec cooldown ${Math.ceil((EXEC_COOLDOWN_MS - (now - st.last_exec_at)) / 60_000)}m`,
    );
    return notes;
  }

  const got = await redis.set(KEY_EXEC_LOCK, String(now), "EX", 120, "NX");
  if (got !== "OK") {
    notes.push("exec lock held");
    return notes;
  }

  try {
    let soldUsdt = 0;
    let soldN = 0;

    if (hard) {
      for (const asset of assets) {
        const r = await sellAssetAllVenues({
          db,
          redis,
          masterKey,
          userId,
          asset,
        });
        soldN += r.sold_n;
        soldUsdt += r.usdt;
      }
      notes.push(`hard flatten sold ${soldN} cells ~$${soldUsdt.toFixed(0)}`);
    } else {
      for (const asset of crashAssets) {
        const r = await sellAssetAllVenues({
          db,
          redis,
          masterKey,
          userId,
          asset,
        });
        soldN += r.sold_n;
        soldUsdt += r.usdt;
        if (r.sold_n)
          notes.push(`asset_sell ${asset} ${r.sold_n}c ~$${r.usdt.toFixed(0)}`);
      }

      if (trim) {
        const { cells } = await listFloatCells(redis, assets);
        cells.sort((a, b) => b.usdt - a.usdt);
        let n = 0;
        for (const cell of cells) {
          if (n >= TRIM_MAX_CELLS_PER_TICK) break;
          const frac = await invFracActual(redis, assets);
          if (frac == null || frac <= TRIM_INV) break;
          const r = await sellFreeAltOnExchange({
            db,
            redis,
            masterKey,
            userId,
            exchange: cell.exchange,
            asset: cell.asset,
            minUsdt: 5,
            tag: "float_risk",
          });
          if (r.sold) {
            n += 1;
            soldN += 1;
            soldUsdt += r.usdtApprox;
            notes.push(
              `trim ${cell.exchange}:${cell.asset} ~$${r.usdtApprox.toFixed(0)}`,
            );
          }
        }
      }
    }

    if (soldN > 0) {
      st.last_exec_at = now;
      st.last_exec_note = notes.join("; ").slice(0, 240);
      opsLog({
        level: "warn",
        scope: "midas2",
        message: "float-risk execute sells",
        meta: { soldN, soldUsdt, notes },
      });
    } else if (!notes.length) {
      notes.push("exec: nothing to sell");
    }
  } finally {
    await redis.del(KEY_EXEC_LOCK);
  }

  return notes;
}

/** EW of p/p0 vs seed basket (hist[0] or first tick prices). */
function relativeIndex(
  prices: Record<string, number>,
  baselinePrices: Record<string, number>,
  assets: string[],
): number | null {
  const ratios: number[] = [];
  for (const a of assets) {
    const p = prices[a];
    const b = baselinePrices[a];
    if (p != null && p > 0 && b != null && b > 0) ratios.push(p / b);
  }
  if (!ratios.length) return null;
  return ratios.reduce((s, x) => s + x, 0) / ratios.length;
}

function assetRet24h(
  hist: HistSample[],
  asset: string,
  nowPx: number,
  now: number,
): number | null {
  const target = now - 24 * 3600_000;
  let best: HistSample | null = null;
  for (const h of hist) {
    if (h.t > target) break;
    if (h.prices[asset] != null) best = h;
  }
  if (!best) {
    // oldest sample if window shorter than 24h
    for (const h of hist) {
      if (h.prices[asset] != null) {
        best = h;
        break;
      }
    }
  }
  const old = best?.prices[asset];
  if (old == null || !(old > 0) || !(nowPx > 0)) return null;
  return nowPx / old - 1;
}

let lastPublic: FloatRiskPublic = {
  mode: "unknown",
  index: null,
  index_ret_pct: null,
  hwm_ret_pct: null,
  soft_halt_until: null,
  inv_frac_target: 0.4,
  inv_frac_actual: null,
  assets_priced: 0,
  assets_total: 0,
  planned: [],
  execute_enabled: false,
  last_tick_at: null,
  note: "not ticked yet",
};

export function getFloatRiskPublicCached(): FloatRiskPublic {
  return lastPublic;
}

export async function getFloatRiskPublic(
  _db: pg.Pool,
  redis: Redis,
): Promise<FloatRiskPublic> {
  const st = await loadState(redis);
  if (st.last_tick_at) {
    // refresh note from redis if process restarted
    lastPublic = {
      ...lastPublic,
      mode: st.mode,
      index: st.index,
      index_ret_pct: st.index_ret_pct,
      hwm_ret_pct: st.hwm_ret_pct,
      soft_halt_until: st.soft_halt_until,
      inv_frac_actual: st.inv_frac_actual,
      planned: st.planned,
      last_tick_at: st.last_tick_at,
    };
  }
  return lastPublic;
}

/** True while soft window active — Legs/shadow should skip NEW takes. */
export async function isFloatRiskSoftHalt(redis: Redis): Promise<boolean> {
  const st = await loadState(redis);
  return st.soft_halt_until != null && Date.now() < st.soft_halt_until;
}

export async function runMidas2FloatRiskTick(params: {
  redis: Redis;
  settings: Map<string, unknown>;
  db?: pg.Pool;
  masterKey?: string;
  userId?: string;
}): Promise<void> {
  const { redis, settings, db, masterKey, userId } = params;
  const enabled = boolSetting(settings, "midas2_float_risk", true);
  const execute = boolSetting(settings, "midas2_float_risk_execute", false);
  let invFracTarget = numSetting(settings, "midas2_inv_frac", 0.4);
  if (!(invFracTarget > 0 && invFracTarget < 1)) invFracTarget = 0.4;

  if (!enabled) {
    lastPublic = {
      ...lastPublic,
      execute_enabled: false,
      note: "midas2_float_risk=false",
      last_tick_at: Date.now(),
    };
    return;
  }

  const assets = assetsFromSettings(settings);
  const now = Date.now();
  const st = await loadState(redis);
  const prices = await loadBybitMids(redis, assets);
  const priced = Object.keys(prices).length;

  if (priced < Math.max(3, Math.ceil(assets.length / 2))) {
    st.mode = "unknown";
    st.planned = [`need Bybit mids (≥${Math.ceil(assets.length / 2)}); got ${priced}`];
    st.last_tick_at = now;
    await saveState(redis, st);
    lastPublic = toPublic(st, invFracTarget, execute, priced, assets.length);
    return;
  }

  // Seed baseline prices on first good tick
  if (!st.baseline || !Object.keys(st.prices).length) {
    st.prices = { ...prices };
    const idx0 = relativeIndex(prices, prices, assets);
    st.baseline = idx0;
    st.hwm = idx0;
    st.index = idx0;
    st.index_ret_pct = 0;
    st.hwm_ret_pct = 0;
    st.mode = "ok";
    st.planned = ["baseline seeded"];
    st.hist = [{ t: now, index: idx0 ?? 1, prices: { ...prices } }];
    st.inv_frac_actual = await invFracActual(redis, assets);
    st.last_tick_at = now;
    await saveState(redis, st);
    lastPublic = toPublic(
      st,
      invFracTarget,
      execute,
      priced,
      assets.length,
      "baseline seeded · observe",
    );
    return;
  }

  const baselinePrices = st.prices;
  // Keep original baseline basket prices frozen in hist[0] if present
  const seedPrices =
    st.hist[0]?.prices && Object.keys(st.hist[0].prices).length
      ? st.hist[0].prices
      : baselinePrices;

  const index = relativeIndex(prices, seedPrices, assets);
  if (index == null) {
    st.mode = "unknown";
    st.last_tick_at = now;
    await saveState(redis, st);
    lastPublic = toPublic(st, invFracTarget, execute, priced, assets.length);
    return;
  }

  if (st.baseline == null) st.baseline = index;
  if (st.hwm == null || index > st.hwm) st.hwm = index;

  const indexRet = index / (st.baseline || index) - 1;
  const hwmRet = st.hwm > 0 ? index / st.hwm - 1 : 0;

  st.index = index;
  st.index_ret_pct = round4(indexRet * 100);
  st.hwm_ret_pct = round4(hwmRet * 100);
  st.inv_frac_actual = await invFracActual(redis, assets);

  st.hist.push({ t: now, index, prices: { ...prices } });
  st.hist = st.hist.filter((h) => now - h.t <= HIST_MAX_MS).slice(-HIST_MAX_N);

  const planned: string[] = [];
  let mode: FloatRiskMode = "ok";
  const crashAssets: string[] = [];
  let wantTrim = false;
  let wantHard = false;

  // Per-asset crash
  for (const a of assets) {
    const px = prices[a];
    if (px == null) continue;
    const r = assetRet24h(st.hist, a, px, now);
    if (r != null && r <= ASSET_CRASH_24H) {
      crashAssets.push(a);
      planned.push(
        `asset_sell ${a} 24h ${pct(r)}${execute ? " (exec)" : " (observe)"}`,
      );
    }
  }

  // Trim
  if (st.inv_frac_actual != null && st.inv_frac_actual > TRIM_INV) {
    mode = "trim";
    wantTrim = true;
    planned.push(
      `trim inv ${pct(st.inv_frac_actual)} > ${pct(TRIM_INV)}${execute ? " (exec)" : " (observe)"}`,
    );
  }

  // Soft (always auto — Halt NEW legs)
  const softHit = indexRet <= SOFT_DD || hwmRet <= SOFT_HWM_DD;
  if (softHit) {
    mode = "soft";
    if (!st.soft_halt_until || st.soft_halt_until < now) {
      st.soft_halt_until = now + SOFT_HALT_MS;
      st.soft_armed = true;
      await enterMidas2Halt(
        redis,
        `${SOFT_HALT_PREFIX} idx ${pct(indexRet)} hwm ${pct(hwmRet)}`,
      );
      planned.push(`soft halt NEW legs until ${new Date(st.soft_halt_until).toISOString()}`);
      opsLog({
        level: "warn",
        scope: "midas2",
        message: "float-risk soft halt",
        meta: { indexRet, hwmRet, until: st.soft_halt_until },
      });
    } else {
      planned.push(`soft active until ${new Date(st.soft_halt_until).toISOString()}`);
    }
  }

  // Hard (dump-aware floor 0)
  if (indexRet <= HARD_DD) {
    mode = "hard";
    wantHard = true;
    if (st.hard_low == null || index < st.hard_low) st.hard_low = index;
    if (st.hard_at == null) st.hard_at = now;
    planned.push(
      `hard flatten floor0 idx ${pct(indexRet)}${execute ? " (exec)" : " (observe)"}`,
    );
    opsLog({
      level: "warn",
      scope: "midas2",
      message: "float-risk hard signal",
      meta: { indexRet, execute },
    });
    void import("./telegramOps.js")
      .then(({ notifyMidas2P0 }) =>
        notifyMidas2P0({
          redis,
          title: execute ? "hard flatten (exec)" : "hard signal (observe)",
          detail: `index ${pct(indexRet)} · inv ${st.inv_frac_actual != null ? pct(st.inv_frac_actual) : "—"}`,
          dedupeKey: `hard:${Math.floor(now / 3_600_000)}`,
          dedupeSec: 3 * 3600,
        }),
      )
      .catch(() => undefined);
  }

  // Expire soft halt
  if (st.soft_halt_until != null && now >= st.soft_halt_until) {
    st.soft_halt_until = null;
    st.soft_armed = false;
    const halt = await getMidas2Halt(redis);
    if (halt.halted && (halt.reason ?? "").startsWith(SOFT_HALT_PREFIX)) {
      await clearMidas2Halt(redis);
      planned.push("soft halt expired · cleared");
    }
  } else if (st.soft_halt_until != null && now < st.soft_halt_until && mode === "ok") {
    mode = "soft";
  }

  // Live sells when armed + credentials present
  if (
    execute &&
    db &&
    masterKey &&
    (wantHard || wantTrim || crashAssets.length > 0)
  ) {
    const execNotes = await executeFloatRiskSells({
      db,
      redis,
      masterKey,
      userId: userId || "float_risk",
      assets,
      hard: wantHard,
      crashAssets: wantHard ? [] : crashAssets,
      trim: wantHard ? false : wantTrim,
      now,
      st,
    });
    for (const n of execNotes) planned.push(n);
  } else if (execute && (wantHard || wantTrim || crashAssets.length > 0)) {
    planned.push("exec skipped: no masterKey/db");
  }

  // Drip rebuild toward inv target after hard episode (bounce + age)
  const dripOn = boolSetting(settings, "midas2_float_drip", true);
  const softActive =
    st.soft_halt_until != null && now < st.soft_halt_until;
  const dripGate =
    index != null
      ? dripEligible({
          st,
          index,
          indexRet,
          invFrac: st.inv_frac_actual,
          invFracTarget,
          softActive,
          now,
        })
      : { ok: false, note: "drip: no index" };
  if (!wantHard && !wantTrim && crashAssets.length === 0) {
    if (!dripOn) {
      planned.push("drip off (midas2_float_drip=false)");
    } else if (!dripGate.ok) {
      if (st.hard_at != null) planned.push(dripGate.note);
    } else if (execute && db && masterKey) {
      const bankUsdt = numSetting(settings, "midas2_bank_usdt", BANK_DEFAULT);
      const dripNotes = await executeFloatRiskDrip({
        db,
        redis,
        masterKey,
        assets,
        invFracTarget,
        bankUsdt,
        now,
        st,
      });
      for (const n of dripNotes) planned.push(n);
    } else if (execute) {
      planned.push("drip skipped: no masterKey/db");
    } else {
      planned.push(`${dripGate.note} (observe)`);
    }
  }

  if (!planned.length) planned.push("ok");

  st.mode = mode;
  st.planned = planned.slice(0, 12);
  st.last_tick_at = now;
  await saveState(redis, st);

  lastPublic = toPublic(
    st,
    invFracTarget,
    execute,
    priced,
    assets.length,
    execute
      ? "execute armed · soft/hard/trim · drip bounce"
      : "observe · soft halt auto · sells/drip off",
  );
}

function toPublic(
  st: FloatRiskState,
  invFracTarget: number,
  execute: boolean,
  priced: number,
  total: number,
  note?: string,
): FloatRiskPublic {
  return {
    mode: st.mode,
    index: st.index != null ? round4(st.index) : null,
    index_ret_pct: st.index_ret_pct,
    hwm_ret_pct: st.hwm_ret_pct,
    soft_halt_until: st.soft_halt_until,
    inv_frac_target: invFracTarget,
    inv_frac_actual:
      st.inv_frac_actual != null ? round4(st.inv_frac_actual) : null,
    assets_priced: priced,
    assets_total: total,
    planned: st.planned,
    execute_enabled: execute,
    last_tick_at: st.last_tick_at,
    note: note ?? (st.mode === "unknown" ? "warming" : "live"),
  };
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
