/**
 * MIDAS 2.0 stage 1 — shadow / paper (no live orders).
 * CORE4 × top7 · BG no-rail bands · traj · Careful+Wide · synthetic inventory.
 * Enable: app_settings midas2_shadow = true
 */
import {
  RedisKeys,
  tokenBaseFromSymbol,
  type ExchangeId,
  type SpreadRow,
} from "@cad/shared";
import type { Redis } from "ioredis";
import {
  applyRegime,
  classifyRegime,
  freshRegimeState,
  pruneProbes,
  type BgBand,
  type BgProbe,
  type RegimeName,
  type RegimeState,
} from "./autopilotRegime.js";
import {
  SHIP_LEGS_BANDS,
  SHIP_WIDE_FLOOR,
  SHIP_WIDE_NTN,
  shipLegsParams,
  shipNetNoRail,
  shipTrajOk,
} from "./midas2ShipPack.js";
import { opsLog } from "./opsLog.js";

export const MIDAS2_CORE4 = [
  "bybit",
  "okx",
  "gate",
  "bingx",
] as const satisfies readonly ExchangeId[];

/** Default top-7 from BT weights; override via midas2_assets JSON array. */
export const MIDAS2_DEFAULT_ASSETS = [
  "WLD",
  "INJ",
  "TIA",
  "STX",
  "NEAR",
  "SAND",
  "OP",
] as const;

const STATE_KEY = "midas2:shadow:state";
const DAY_KEY_PREFIX = "midas2:shadow:day:";
const REGIME_KEY = "midas2:shadow:regime";
const BANK_DEFAULT = 28_000;
const INV_FRAC = 0.5;

export type Midas2Book = "careful" | "wide";

export type Midas2DayStats = {
  ymd: string;
  would_take: number;
  would_careful: number;
  would_wide: number;
  skip_inv: number;
  skip_traj: number;
  skip_gate: number;
  skip_universe: number;
  /** Raw shadow pick (no E1 gate, ntn up to ntnCap). Diagnostic. */
  would_pnl_usdt: number;
  /** R3: subset of raw takes with nr ≥ live E1 need (max(floor+buf, live_min_nr)). */
  would_take_e1: number;
  /** R3: PnL of E1-eligible takes at live notional (min(ntn, smoke_max)). */
  would_pnl_e1_usdt: number;
  by_regime: Record<string, { n: number; pnl: number }>;
  updated_at: number;
};

export type Midas2ShadowPublic = {
  enabled: boolean;
  last_tick_at: number | null;
  regime: RegimeName | null;
  day: Midas2DayStats | null;
  assets: string[];
  venues: string[];
  synth_inv_usdt: number;
  synth_cash_usdt: number;
  error: string | null;
};

type SynthBooks = {
  cash: Record<string, number>;
  inv: Record<string, number>; // `${venue}|${asset}`
  target_inv: Record<string, number>;
};

type ShadowPersist = {
  books: SynthBooks;
  route_until: Record<string, number>;
  holds: Array<{ until: number; asset: string; book: Midas2Book }>;
  seeded: boolean;
};

function boolSetting(map: Map<string, unknown>, key: string, d: boolean): boolean {
  const v = map.get(key);
  if (v === true || v === false) return v;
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
    if (a.length > 0) return a;
  }
  if (typeof raw === "string") {
    try {
      const j = JSON.parse(raw) as unknown;
      if (Array.isArray(j)) {
        const a = j.map((x) => String(x).toUpperCase()).filter(Boolean);
        if (a.length > 0) return a;
      }
    } catch {
      /* ignore */
    }
  }
  return [...MIDAS2_DEFAULT_ASSETS];
}

function ymdUtc7(now = Date.now()): string {
  const d = new Date(now + 7 * 3600_000);
  return d.toISOString().slice(0, 10);
}

function invKey(venue: string, asset: string): string {
  return `${venue}|${asset}`;
}

function freshBooks(assets: string[], bank: number): SynthBooks {
  const cashBudget = bank * (1 - INV_FRAC);
  const invBudget = bank * INV_FRAC;
  const cash: Record<string, number> = {};
  for (const v of MIDAS2_CORE4) cash[v] = cashBudget / MIDAS2_CORE4.length;
  const keys: string[] = [];
  for (const v of MIDAS2_CORE4) {
    for (const a of assets) keys.push(invKey(v, a));
  }
  const per = keys.length ? invBudget / keys.length : 0;
  const inv: Record<string, number> = {};
  const target_inv: Record<string, number> = {};
  for (const k of keys) {
    inv[k] = per;
    target_inv[k] = per;
  }
  return { cash, inv, target_inv };
}

function freshPersist(assets: string[], bank: number): ShadowPersist {
  return {
    books: freshBooks(assets, bank),
    route_until: {},
    holds: [],
    seeded: true,
  };
}

async function loadPersist(
  redis: Redis,
  assets: string[],
  bank: number,
): Promise<ShadowPersist> {
  const raw = await redis.get(STATE_KEY);
  if (!raw) return freshPersist(assets, bank);
  try {
    const j = JSON.parse(raw) as ShadowPersist;
    if (!j.books?.cash) return freshPersist(assets, bank);
    return j;
  } catch {
    return freshPersist(assets, bank);
  }
}

async function savePersist(redis: Redis, p: ShadowPersist): Promise<void> {
  await redis.set(STATE_KEY, JSON.stringify(p), "EX", 7 * 86_400);
}

async function loadDay(redis: Redis, ymd: string): Promise<Midas2DayStats> {
  const raw = await redis.get(`${DAY_KEY_PREFIX}${ymd}`);
  if (raw) {
    try {
      const j = JSON.parse(raw) as Partial<Midas2DayStats>;
      // R3 fields are new — default for days written before deploy
      return {
        ...(j as Midas2DayStats),
        would_take_e1: Number(j.would_take_e1) || 0,
        would_pnl_e1_usdt: Number(j.would_pnl_e1_usdt) || 0,
      };
    } catch {
      /* fallthrough */
    }
  }
  return {
    ymd,
    would_take: 0,
    would_careful: 0,
    would_wide: 0,
    skip_inv: 0,
    skip_traj: 0,
    skip_gate: 0,
    skip_universe: 0,
    would_pnl_usdt: 0,
    would_take_e1: 0,
    would_pnl_e1_usdt: 0,
    by_regime: {},
    updated_at: Date.now(),
  };
}

async function saveDay(redis: Redis, day: Midas2DayStats): Promise<void> {
  day.updated_at = Date.now();
  await redis.set(
    `${DAY_KEY_PREFIX}${day.ymd}`,
    JSON.stringify(day),
    "EX",
    14 * 86_400,
  );
}

async function loadM2Regime(redis: Redis): Promise<RegimeState> {
  const raw = await redis.get(REGIME_KEY);
  if (!raw) return freshRegimeState();
  try {
    const j = JSON.parse(raw) as RegimeState;
    if (!Array.isArray(j.probes)) j.probes = [];
    return j;
  } catch {
    return freshRegimeState();
  }
}

async function saveM2Regime(redis: Redis, st: RegimeState): Promise<void> {
  st.updated_at = Date.now();
  // slim probes
  if (st.probes.length > 4000) st.probes = st.probes.slice(-4000);
  await redis.set(REGIME_KEY, JSON.stringify(st), "EX", 3 * 3600);
}

const netNoRail = shipNetNoRail;
const legsParams = shipLegsParams;
const trajOk = shipTrajOk;

function bumpRegime(
  day: Midas2DayStats,
  regime: string,
  pnl: number,
  took: boolean,
): void {
  if (!day.by_regime[regime]) day.by_regime[regime] = { n: 0, pnl: 0 };
  if (took) {
    day.by_regime[regime].n += 1;
    day.by_regime[regime].pnl += pnl;
  }
}

let lastPublic: Midas2ShadowPublic = {
  enabled: false,
  last_tick_at: null,
  regime: null,
  day: null,
  assets: [...MIDAS2_DEFAULT_ASSETS],
  venues: [...MIDAS2_CORE4],
  synth_inv_usdt: 0,
  synth_cash_usdt: 0,
  error: null,
};

export function getMidas2ShadowPublic(): Midas2ShadowPublic {
  return lastPublic;
}

export async function runMidas2ShadowTick(params: {
  redis: Redis;
  settings: Map<string, unknown>;
}): Promise<void> {
  const { redis, settings } = params;
  const enabled = boolSetting(settings, "midas2_shadow", false);
  if (!enabled) {
    lastPublic = { ...lastPublic, enabled: false, error: null };
    return;
  }

  const assets = assetsFromSettings(settings);
  const assetSet = new Set(assets);
  const coreSet = new Set<string>(MIDAS2_CORE4);
  const bank = numSetting(settings, "midas2_bank_usdt", BANK_DEFAULT);
  const now = Date.now();
  const ymd = ymdUtc7(now);

  try {
    const [persist, day, regimeSt, spreadIds] = await Promise.all([
      loadPersist(redis, assets, bank),
      loadDay(redis, ymd),
      loadM2Regime(redis),
      redis.zrevrange(RedisKeys.spreadsIndex, 0, 199),
    ]);

    const spreads: SpreadRow[] = [];
    if (spreadIds.length) {
      const pipe = redis.pipeline();
      for (const id of spreadIds) pipe.get(RedisKeys.spread(id));
      const raws = await pipe.exec();
      for (const row of raws ?? []) {
        const body = row?.[1];
        if (typeof body !== "string") continue;
        try {
          spreads.push(JSON.parse(body) as SpreadRow);
        } catch {
          /* skip */
        }
      }
    }

    // BG probes on no-rail Legs bands (mapped onto low/mid/high slots)
    pruneProbes(regimeSt, now, 60);
    for (const s of spreads) {
      if (!coreSet.has(s.buy_exchange) || !coreSet.has(s.sell_exchange)) continue;
      const asset = tokenBaseFromSymbol(s.symbol);
      if (!assetSet.has(asset)) continue;
      const nr = netNoRail(s, 400);
      for (const { band, need } of SHIP_LEGS_BANDS) {
        if (nr < need) continue;
        const survived = nr >= need - 0.1 && !s.thin && !s.stale;
        const probe: BgProbe = { ts: now, band: band as BgBand, survived };
        regimeSt.probes.push(probe);
      }
    }
    const stats = bandStatsLocal(regimeSt);
    if (stats.mid.surv != null && stats.mid.n >= 4) {
      regimeSt.mid_ema =
        regimeSt.mid_ema == null
          ? stats.mid.surv
          : 0.92 * regimeSt.mid_ema + 0.08 * stats.mid.surv;
    }
    let regime = classifyRegime(stats, regimeSt.mid_ema);
    applyRegime(regimeSt, regime, now);
    regime = regimeSt.regime;
    await saveM2Regime(redis, regimeSt);

    const careful = legsParams(regime);
    if (careful.sitout) {
      await savePersist(redis, persist);
      await saveDay(redis, day);
      lastPublic = publish(enabled, now, regime, day, assets, persist);
      return;
    }

    // Float-risk soft halt: skip NEW shadow takes (observe Legs pause)
    try {
      const { isFloatRiskSoftHalt } = await import("./midas2FloatRisk.js");
      if (await isFloatRiskSoftHalt(redis)) {
        await savePersist(redis, persist);
        await saveDay(redis, day);
        lastPublic = publish(enabled, now, regime, day, assets, persist);
        return;
      }
    } catch {
      /* non-fatal */
    }

    persist.holds = persist.holds.filter((h) => h.until > now);

    // Rank candidates by no-rail net
    type Cand = {
      s: SpreadRow;
      asset: string;
      nr: number;
      book: Midas2Book;
      floor: number;
      ntnCap: number;
    };
    const cands: Cand[] = [];
    for (const s of spreads) {
      if (!coreSet.has(s.buy_exchange) || !coreSet.has(s.sell_exchange)) {
        day.skip_universe += 1;
        continue;
      }
      const asset = tokenBaseFromSymbol(s.symbol);
      if (!assetSet.has(asset)) {
        day.skip_universe += 1;
        continue;
      }
      if (s.thin || s.stale) {
        day.skip_gate += 1;
        continue;
      }
      const nr = netNoRail(s, careful.ntn);
      if (nr >= careful.floor) {
        cands.push({
          s,
          asset,
          nr,
          book: "careful",
          floor: careful.floor,
          ntnCap: careful.ntn,
        });
      } else if (nr >= SHIP_WIDE_FLOOR) {
        // Wide gap-fill candidate (only if Careful path doesn't fire)
        cands.push({
          s,
          asset,
          nr,
          book: "wide",
          floor: SHIP_WIDE_FLOOR,
          ntnCap: SHIP_WIDE_NTN,
        });
      } else {
        day.skip_gate += 1;
      }
    }
    cands.sort((a, b) => b.nr - a.nr);

    // R3: live E1 gate (same settings as legsTick) — diagnostic counters only.
    const liveMinNr = numSetting(settings, "midas2_legs_live_min_nr", 0.4);
    const liveBuf = numSetting(settings, "midas2_legs_live_edge_buffer_pct", 0.1);
    const smokeMaxUsdt = numSetting(settings, "midas2_smoke_max_usdt", 150);

    const tryTake = (c: Cand): boolean => {
      const rk = `${c.book}|${c.asset}|${c.s.buy_exchange}|${c.s.sell_exchange}`;
      if ((persist.route_until[rk] ?? 0) > now) return false;
      if (persist.holds.some((h) => h.asset === c.asset)) return false;
      if (!trajOk(c.s, c.floor)) {
        day.skip_traj += 1;
        return false;
      }
      const sellK = invKey(c.s.sell_exchange, c.asset);
      const invAvail = persist.books.inv[sellK] ?? 0;
      const cashAvail = persist.books.cash[c.s.buy_exchange] ?? 0;
      if (invAvail < 50 || cashAvail < 50) {
        day.skip_inv += 1;
        return false;
      }
      const ntn = Math.min(c.ntnCap, invAvail, cashAvail);
      if (ntn < 50) {
        day.skip_inv += 1;
        return false;
      }
      const edge = c.nr - 0.05;
      const pnl = (ntn * edge) / 100;
      const cdMs = (c.book === "wide" ? 25 : careful.cdMin) * 60_000;
      persist.route_until[rk] = now + cdMs;
      persist.holds.push({
        until: now + 3_000,
        asset: c.asset,
        book: c.book,
      });
      persist.books.cash[c.s.buy_exchange] = cashAvail - ntn;
      persist.books.inv[invKey(c.s.buy_exchange, c.asset)] =
        (persist.books.inv[invKey(c.s.buy_exchange, c.asset)] ?? 0) + ntn;
      persist.books.inv[sellK] = invAvail - ntn;
      persist.books.cash[c.s.sell_exchange] =
        (persist.books.cash[c.s.sell_exchange] ?? 0) + ntn + pnl;
      day.would_take += 1;
      if (c.book === "careful") day.would_careful += 1;
      else day.would_wide += 1;
      day.would_pnl_usdt += pnl;
      // R3: E1-eligible = would pass live gate (floor+buf and absolute min nr).
      const e1Need = Math.max(c.floor + Math.max(0, liveBuf), Math.max(0, liveMinNr));
      if (c.nr + 1e-12 >= e1Need) {
        day.would_take_e1 += 1;
        day.would_pnl_e1_usdt += (Math.min(ntn, smokeMaxUsdt) * edge) / 100;
      }
      bumpRegime(day, regime, pnl, true);
      return true;
    };

    // Careful first (gap-fill Wide only if Careful did not fire)
    let took = false;
    for (const c of cands) {
      if (c.book !== "careful") continue;
      if (tryTake(c)) {
        took = true;
        break;
      }
    }
    if (!took) {
      for (const c of cands) {
        if (c.book !== "wide") continue;
        if (tryTake(c)) break;
      }
    }

    await savePersist(redis, persist);
    await saveDay(redis, day);
    lastPublic = publish(enabled, now, regime, day, assets, persist);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    lastPublic = { ...lastPublic, enabled: true, error: msg.slice(0, 200) };
    opsLog({
      level: "warn",
      scope: "midas2",
      message: "shadow tick failed",
      meta: { err: msg.slice(0, 200) },
    });
  }
}

function publish(
  enabled: boolean,
  now: number,
  regime: RegimeName,
  day: Midas2DayStats,
  assets: string[],
  persist: ShadowPersist,
): Midas2ShadowPublic {
  const inv = Object.values(persist.books.inv).reduce((a, b) => a + b, 0);
  const cash = Object.values(persist.books.cash).reduce((a, b) => a + b, 0);
  return {
    enabled,
    last_tick_at: now,
    regime,
    day,
    assets,
    venues: [...MIDAS2_CORE4],
    synth_inv_usdt: Math.round(inv * 100) / 100,
    synth_cash_usdt: Math.round(cash * 100) / 100,
    error: null,
  };
}

function bandStatsLocal(st: RegimeState): Record<
  BgBand,
  { n: number; surv: number | null }
> {
  const by: Record<BgBand, number[]> = { low: [], mid: [], high: [] };
  for (const p of st.probes) by[p.band].push(p.survived ? 1 : 0);
  const out = {} as Record<BgBand, { n: number; surv: number | null }>;
  for (const k of ["low", "mid", "high"] as BgBand[]) {
    const vals = by[k];
    const n = vals.length;
    out[k] = {
      n,
      surv: n ? vals.reduce((a, b) => a + b, 0) / n : null,
    };
  }
  return out;
}

/** Text block for TG daily digest. */
export function formatMidas2ShadowDigest(day: Midas2DayStats | null): string {
  if (!day) return "MIDAS 2.0 shadow: нет данных за сутки";
  const reg = Object.entries(day.by_regime)
    .map(([k, v]) => `${k}:${v.n}`)
    .join(" ") || "—";
  return [
    `MIDAS 2.0 shadow ${day.ymd}`,
    `would_take ${day.would_take} (C ${day.would_careful} / W ${day.would_wide})`,
    `would_pnl $${day.would_pnl_usdt.toFixed(0)}`,
    `skip inv ${day.skip_inv} · traj ${day.skip_traj} · gate ${day.skip_gate}`,
    `regime ${reg}`,
  ].join("\n");
}

export async function loadMidas2DayForDigest(
  redis: Redis,
): Promise<Midas2DayStats | null> {
  return loadDay(redis, ymdUtc7());
}
