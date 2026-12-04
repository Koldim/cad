/**
 * MIDAS 2.0 stage 3 — tiny live legs tick.
 * Picks one CORE4×top7 no-rail candidate (same gates as shadow) and fires
 * executeDualLegs when midas2_live + midas2_spot_execute are on.
 * Caps quote by smoke / EXEC size ladder (shipSizeCapUsdt). Soft-halt / toxic sitout skip NEW.
 */
import {
  RedisKeys,
  tokenBaseFromSymbol,
  type ExchangeId,
  type SpreadRow,
} from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { isFloatRiskSoftHalt } from "./midas2FloatRisk.js";
import { totalLegsPnl } from "./legsPnl.js";
import {
  MIDAS2_CORE4,
  MIDAS2_DEFAULT_ASSETS,
} from "./midas2Shadow.js";
import {
  SHIP_SIZE_EXEC_DEFAULT_USDT,
  SHIP_WIDE_FLOOR,
  shipLegsParams,
  shipLiveEffectiveFloor,
  shipNetNoRail,
  shipOneLegMeter,
  shipSizeCapUsdt,
  shipTrajOk,
} from "./midas2ShipPack.js";
import { executeDualLegs, getLegsDayStats } from "./legsExecutor.js";
import { getMidas2Halt } from "./legsHalt.js";
import { opsLog } from "./opsLog.js";

const LOCK_KEY = "midas2:legs:tick_lock";
const COOLDOWN_KEY = "midas2:legs:live_cooldown_until";
/** Smoke: at most one live attempt per this window. */
const LIVE_COOLDOWN_MS = 10 * 60_000;
const MIN_LIVE_USDT = 40;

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
    if (a.length) return a;
  }
  return [...MIDAS2_DEFAULT_ASSETS];
}

type BalRow = {
  asset?: string;
  free?: number;
  total?: number;
  usdt_value?: number;
};

async function venueFreeUsdt(redis: Redis, ex: ExchangeId): Promise<number> {
  const raw = await redis.get(`balances:${ex}`);
  if (!raw) return 0;
  try {
    const j = JSON.parse(raw) as
      | BalRow[]
      | { assets?: BalRow[]; balances?: BalRow[] };
    const list = Array.isArray(j)
      ? j
      : Array.isArray(j.assets)
        ? j.assets
        : Array.isArray(j.balances)
          ? j.balances
          : [];
    const row = list.find((a) => String(a.asset ?? "").toUpperCase() === "USDT");
    return Math.max(0, Number(row?.free) || 0);
  } catch {
    return 0;
  }
}

async function venueFreeAssetUsdt(
  redis: Redis,
  ex: ExchangeId,
  asset: string,
  px: number,
): Promise<{ freeQty: number; usdt: number }> {
  const raw = await redis.get(`balances:${ex}`);
  if (!raw) return { freeQty: 0, usdt: 0 };
  try {
    const j = JSON.parse(raw) as
      | BalRow[]
      | { assets?: BalRow[]; balances?: BalRow[] };
    const list = Array.isArray(j)
      ? j
      : Array.isArray(j.assets)
        ? j.assets
        : Array.isArray(j.balances)
          ? j.balances
          : [];
    const row = list.find(
      (a) => String(a.asset ?? "").toUpperCase() === asset.toUpperCase(),
    );
    const freeQty = Math.max(0, Number(row?.free) || 0);
    let usdt = Number(row?.usdt_value) || 0;
    if (!(usdt > 0) && freeQty > 0 && px > 0) usdt = freeQty * px;
    return { freeQty, usdt };
  } catch {
    return { freeQty: 0, usdt: 0 };
  }
}

async function loadRegimeName(redis: Redis): Promise<string> {
  const raw = await redis.get("midas2:shadow:regime");
  if (!raw) return "warmup";
  try {
    const j = JSON.parse(raw) as { regime?: string };
    return j.regime || "warmup";
  } catch {
    return "warmup";
  }
}

type Cand = {
  s: SpreadRow;
  asset: string;
  nr: number;
  book: "careful" | "wide";
  floor: number;
};

/** Higher = faster path from SG (bybit/bingx ~40ms · okx/gate ~290ms). */
function venueFastScore(buy: string, sell: string): number {
  const leg = (ex: string): number => {
    if (ex === "bybit" || ex === "bingx") return 2;
    if (ex === "okx") return 1;
    return 0; // gate / unknown
  };
  let score = leg(buy) + leg(sell);
  if (buy === "gate" || sell === "gate") score -= 1;
  return score;
}

/**
 * Within Δ bps of best nr, prefer faster venues (L3).
 * nr is percent (e.g. 0.37); bps=6 → allow 0.06% below best.
 */
function rankPreferFast(cands: Cand[], bps: number): Cand[] {
  if (cands.length <= 1) return cands;
  const best = cands[0]!.nr;
  const delta = Math.max(0, bps) / 100; // bps → percent points
  const pool = cands.filter((c) => best - c.nr <= delta);
  const rest = cands.filter((c) => best - c.nr > delta);
  pool.sort((a, b) => {
    const ds =
      venueFastScore(b.s.buy_exchange, b.s.sell_exchange) -
      venueFastScore(a.s.buy_exchange, a.s.sell_exchange);
    if (ds !== 0) return ds;
    return b.nr - a.nr;
  });
  return [...pool, ...rest];
}

/** Floor base qty to step (E1.2 dust align). */
function floorQty(qty: number, step: number): number {
  if (!(qty > 0)) return 0;
  if (!(step > 0)) return qty;
  const n = Math.floor(qty / step + 1e-12) * step;
  const decimals = String(step).includes(".")
    ? String(step).split(".")[1]!.length
    : 0;
  return Number(n.toFixed(Math.min(decimals, 8)));
}

/**
 * One attempt per cooldown when live flags on.
 * Safe no-op if flags off / halted / no candidate / inventory thin.
 */
export async function runMidas2LegsTick(params: {
  db: pg.Pool;
  redis: Redis;
  settings: Map<string, unknown>;
  masterKey?: string;
}): Promise<void> {
  const { db, redis, settings, masterKey } = params;
  if (!masterKey) return;
  if (!boolSetting(settings, "midas2_live", false)) return;
  if (!boolSetting(settings, "midas2_spot_execute", false)) return;
  if (boolSetting(settings, "midas2_halt", false)) return;

  const halt = await getMidas2Halt(redis);
  if (halt.halted) return;
  if (await isFloatRiskSoftHalt(redis)) return;

  const smokeMax = numSetting(settings, "midas2_smoke_max_usdt", 120);
  const sizeMax = numSetting(
    settings,
    "midas2_size_max_usdt",
    SHIP_SIZE_EXEC_DEFAULT_USDT,
  );
  const day = await getLegsDayStats(redis);
  const meter = shipOneLegMeter({
    dual_fill: day.dual_fill,
    one_leg: day.one_leg,
    none: day.none,
  });
  const size = shipSizeCapUsdt({
    profile: meter.profile,
    smokeMaxUsdt: smokeMax,
    sizeMaxUsdt: sizeMax,
    // R1: dual + one_leg realized (red-day guard)
    dayPnlUsdt: totalLegsPnl(day),
    dayTakes: day.dual_fill + day.one_leg,
  });
  const quoteCap = size.cap_usdt;
  if (!(quoteCap >= MIN_LIVE_USDT)) return;

  const untilRaw = await redis.get(COOLDOWN_KEY);
  const until = Number(untilRaw) || 0;
  if (until > Date.now()) return;

  const got = await redis.set(LOCK_KEY, String(Date.now()), "EX", 90, "NX");
  if (got !== "OK") return;

  try {
    const regime = await loadRegimeName(redis);
    const careful = shipLegsParams(regime);
    if (careful.sitout) return;

    const assets = assetsFromSettings(settings);
    const assetSet = new Set(assets);
    const coreSet = new Set<string>(MIDAS2_CORE4);

    const spreadIds = await redis.zrevrange(RedisKeys.spreadsIndex, 0, 199);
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

    const cands: Cand[] = [];
    for (const s of spreads) {
      if (!coreSet.has(s.buy_exchange) || !coreSet.has(s.sell_exchange)) continue;
      const asset = tokenBaseFromSymbol(s.symbol);
      if (!assetSet.has(asset)) continue;
      if (s.thin || s.stale) continue;
      const nr = shipNetNoRail(s, Math.min(careful.ntn, quoteCap));
      if (nr >= careful.floor) {
        cands.push({ s, asset, nr, book: "careful", floor: careful.floor });
      } else if (nr >= SHIP_WIDE_FLOOR) {
        cands.push({ s, asset, nr, book: "wide", floor: SHIP_WIDE_FLOOR });
      }
    }
    cands.sort((a, b) => b.nr - a.nr);

    const preferFast = boolSetting(settings, "midas2_legs_prefer_fast", true);
    const preferBps = numSetting(settings, "midas2_legs_prefer_fast_bps", 6);
    // E1.1 — live edge gate (nr already fee-aware; buffer = IOC+dust cushion)
    const liveBuf = numSetting(settings, "midas2_legs_live_edge_buffer_pct", 0.1);
    const liveMinNr = numSetting(settings, "midas2_legs_live_min_nr", 0.4);
    // E1.4 — tighter IOC buffers vs old ×1.0015 / ×0.9985
    const buyBuf = numSetting(settings, "midas2_legs_ioc_buy_buf", 1.001);
    const sellBuf = numSetting(settings, "midas2_legs_ioc_sell_buf", 0.999);
    const qtyStep = numSetting(settings, "midas2_legs_qty_step", 0.001);

    const trajOk = (book: "careful" | "wide"): Cand[] => {
      const list = cands.filter((c) => {
        if (c.book !== book) return false;
        if (!shipTrajOk(c.s, c.floor)) return false;
        const need = shipLiveEffectiveFloor({
          bookFloor: c.floor,
          liveBufferPct: liveBuf,
          liveMinNr,
        });
        return c.nr + 1e-12 >= need;
      });
      return preferFast ? rankPreferFast(list, preferBps) : list;
    };

    const ordered = [...trajOk("careful"), ...trajOk("wide")];
    if (!ordered.length) {
      const best = cands[0];
      if (best) {
        opsLog({
          scope: "midas2",
          message: "legs tick skip live edge",
          meta: {
            best_nr: best.nr,
            book: best.book,
            floor: best.floor,
            need: shipLiveEffectiveFloor({
              bookFloor: best.floor,
              liveBufferPct: liveBuf,
              liveMinNr,
            }),
            live_buf: liveBuf,
            live_min_nr: liveMinNr,
          },
        });
      }
      return;
    }

    let pick: Cand | null = null;
    let buyPx = 0;
    let sellPx = 0;
    let quote = 0;
    let baseQty = 0;
    let buyLimitPx = 0;
    let sellLimitPx = 0;
    let inv = { freeQty: 0, usdt: 0 };
    let preferMeta: Record<string, unknown> | null = null;

    for (const c of ordered) {
      const sp =
        Number(c.s.sell_vwap) > 0
          ? Number(c.s.sell_vwap)
          : Number(c.s.buy_vwap) > 0
            ? Number(c.s.buy_vwap)
            : 0;
      const bp = Number(c.s.buy_vwap) > 0 ? Number(c.s.buy_vwap) : sp;
      if (!(sp > 0) || !(bp > 0)) continue;

      const cash = await venueFreeUsdt(redis, c.s.buy_exchange);
      const invRow = await venueFreeAssetUsdt(
        redis,
        c.s.sell_exchange,
        c.asset,
        sp,
      );
      const qCap = Math.min(quoteCap, cash * 0.98, invRow.usdt * 0.98);
      if (!(qCap >= MIN_LIVE_USDT)) {
        opsLog({
          scope: "midas2",
          message: "legs tick skip thin inventory",
          meta: {
            symbol: c.s.symbol,
            buy: c.s.buy_exchange,
            sell: c.s.sell_exchange,
            cash,
            invUsdt: invRow.usdt,
            quoteCap,
            sizeUnlocked: size.unlocked,
            profile: meter.profile,
            prefer_fast: preferFast,
          },
        });
        continue;
      }

      // E1.2+E1.4: size sell from expected buy qty at buy IOC limit (not sellPx)
      const bLimit = bp * buyBuf;
      const sLimit = sp * sellBuf;
      if (!(bLimit > 0) || !(sLimit > 0)) continue;
      let bq = floorQty((qCap / bLimit) * 0.998, qtyStep);
      bq = Math.min(bq, invRow.freeQty * 0.998);
      bq = floorQty(bq, qtyStep);
      const quoteBuy = Math.min(qCap, Number((bq * bLimit).toFixed(2)));
      if (!(bq > 0) || !(quoteBuy >= MIN_LIVE_USDT)) {
        opsLog({
          scope: "midas2",
          message: "legs tick skip qty",
          meta: {
            baseQty: bq,
            freeQty: invRow.freeQty,
            quote: quoteBuy,
            buyLimit: bLimit,
            qty_step: qtyStep,
            prefer_fast: preferFast,
          },
        });
        continue;
      }

      const need = shipLiveEffectiveFloor({
        bookFloor: c.floor,
        liveBufferPct: liveBuf,
        liveMinNr,
      });
      preferMeta = {
        prefer_fast: preferFast,
        prefer_bps: preferBps,
        fast_score: venueFastScore(c.s.buy_exchange, c.s.sell_exchange),
        has_gate:
          c.s.buy_exchange === "gate" || c.s.sell_exchange === "gate",
        cand_i: ordered.indexOf(c),
        live_need: need,
        live_buf: liveBuf,
        ioc_buy_buf: buyBuf,
        ioc_sell_buf: sellBuf,
        qty_step: qtyStep,
        size_note: size.note,
      };

      pick = c;
      buyPx = bp;
      sellPx = sp;
      quote = quoteBuy;
      baseQty = bq;
      buyLimitPx = bLimit;
      sellLimitPx = sLimit;
      inv = invRow;
      break;
    }

    if (!pick) return;

    // Arm cooldown before fire so a crash mid-flight still rate-limits.
    await redis.set(
      COOLDOWN_KEY,
      String(Date.now() + LIVE_COOLDOWN_MS),
      "PX",
      LIVE_COOLDOWN_MS,
    );

    opsLog({
      scope: "midas2",
      message: "legs tick fire",
      meta: {
        symbol: pick.s.symbol,
        book: pick.book,
        nr: pick.nr,
        quote,
        quoteCap,
        sizeUnlocked: size.unlocked,
        profile: meter.profile,
        baseQty,
        buy: pick.s.buy_exchange,
        sell: pick.s.sell_exchange,
        invFreeQty: inv.freeQty,
        buyLimitPx,
        sellLimitPx,
        buyPx,
        sellPx,
        ...preferMeta,
      },
    });

    const outcome = await executeDualLegs(db, redis, masterKey, {
      symbol: pick.s.symbol,
      buyEx: pick.s.buy_exchange,
      sellEx: pick.s.sell_exchange,
      quoteUsdt: quote,
      baseQty,
      deadlineMs: 4_000,
      buyLimitPx,
      sellLimitPx,
    });

    opsLog({
      scope: "midas2",
      message: "legs tick done",
      meta: {
        kind: outcome.kind,
        elapsed: outcome.elapsed_ms,
        pnl: outcome.kind === "dual_fill" ? outcome.pnl_usdt : null,
      },
    });
  } catch (err) {
    opsLog({
      level: "warn",
      scope: "midas2",
      message: "legs tick failed",
      meta: { err: err instanceof Error ? err.message : String(err) },
    });
  } finally {
    await redis.del(LOCK_KEY);
  }
}
