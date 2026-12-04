/**
 * MIDAS 2.0 stage 3 — dual-leg executor (buy@A + sell@B).
 * Default OFF: midas2_live + midas2_spot_execute required.
 * Cap: midas2_smoke_max_usdt; SHIP_EXEC may raise to midas2_size_max_usdt (stage 7).
 * Default: parallel market legs + C1 hedge on one_leg.
 * Optional IOC/limit: midas2_legs_ioc=true + buy/sell limit px on intent.
 * Accounting (R1/R2/R4): see legsPnl.ts
 */
import { randomUUID } from "node:crypto";
import { tokenBaseFromSymbol, type ExchangeId } from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { getMidas2Halt } from "./legsHalt.js";
import { opsLog, opsError } from "./opsLog.js";
import {
  makeClientOrderId,
  spotCancelOrder,
  spotIocBuy,
  spotIocSell,
  spotMarketBuy,
  spotMarketSell,
  type SpotOrder,
} from "./spot/index.js";
import { MIDAS2_CORE4 } from "./midas2Shadow.js";
import {
  SHIP_SIZE_EXEC_DEFAULT_USDT,
  shipOneLegMeter,
  shipSizeCapUsdt,
} from "./midas2ShipPack.js";
import {
  applyLegsOutcome,
  dualLegPnl,
  emptyLegsDay,
  normalizeLegsDay,
  oneLegPnl,
  totalLegsPnl,
  type LegsDayStats,
  type LegsOutcome,
} from "./legsPnl.js";

export type { LegsDayStats, LegsOutcome } from "./legsPnl.js";

const DAY_KEY_PREFIX = "midas2:legs:day:";
const LAST_KEY = "midas2:legs:last";
const DEFAULT_SMOKE_MAX = 120;
const DEFAULT_DEADLINE_MS = 2_500;

export type LegsIntent = {
  symbol: string;
  buyEx: ExchangeId;
  sellEx: ExchangeId;
  quoteUsdt: number;
  baseQty: number;
  deadlineMs?: number;
  /** Optional stable id; else random UUID. */
  tradeId?: string;
  /** Limit IOC prices (required when style=ioc). */
  buyLimitPx?: number;
  sellLimitPx?: number;
  /** Override settings: market | ioc */
  style?: "market" | "ioc";
};

export type LegsPublic = {
  live_enabled: boolean;
  spot_execute: boolean;
  halted: boolean;
  halt_reason: string | null;
  smoke_max_usdt: number;
  size_max_usdt: number;
  quote_cap_usdt: number;
  size_unlocked: boolean;
  ship_profile: string;
  legs_ioc: boolean;
  day: LegsDayStats | null;
  last: LegsOutcome | null;
  note: string;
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

function ymdUtc7(now = Date.now()): string {
  const d = new Date(now + 7 * 3600_000);
  return d.toISOString().slice(0, 10);
}

async function loadSettings(db: pg.Pool): Promise<Map<string, unknown>> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  return new Map(rows.map((r) => [r.key, r.value_json]));
}

export function makeLegsClientOrderId(
  tradeId: string,
  kind: "b" | "s" | "h",
): string {
  // reuse guided helper shape but distinct prefix via tradeId slice
  const base = makeClientOrderId(tradeId, kind === "s" ? "s" : kind === "h" ? "u" : "b");
  return `l${base.slice(1)}`.slice(0, 36);
}

function filledOk(o: SpotOrder | null | undefined): boolean {
  if (!o) return false;
  return o.filledQty > 0 && (o.status === "Filled" || o.status === "PartiallyFilled" || o.status === "PartiallyFilledCanceled");
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function loadDay(redis: Redis, ymd: string): Promise<LegsDayStats> {
  const raw = await redis.get(`${DAY_KEY_PREFIX}${ymd}`);
  if (raw) {
    try {
      return normalizeLegsDay(JSON.parse(raw), ymd);
    } catch {
      /* fallthrough */
    }
  }
  return emptyLegsDay(ymd);
}

/** Today legs counters (UTC+7 day key) — for ship meter / size ladder. */
export async function getLegsDayStats(redis: Redis): Promise<LegsDayStats> {
  return loadDay(redis, ymdUtc7());
}

function quoteCapFromSettings(
  settings: Map<string, unknown>,
  day: LegsDayStats,
): {
  smokeMax: number;
  sizeMax: number;
  cap: number;
  unlocked: boolean;
  profile: string;
  note: string;
} {
  const smokeMax = numSetting(
    settings,
    "midas2_smoke_max_usdt",
    DEFAULT_SMOKE_MAX,
  );
  const sizeMax = numSetting(
    settings,
    "midas2_size_max_usdt",
    SHIP_SIZE_EXEC_DEFAULT_USDT,
  );
  const meter = shipOneLegMeter({
    dual_fill: day.dual_fill,
    one_leg: day.one_leg,
    none: day.none,
  });
  const size = shipSizeCapUsdt({
    profile: meter.profile,
    smokeMaxUsdt: smokeMax,
    sizeMaxUsdt: sizeMax,
    // R1: red-day guard sees one_leg losses too (dual + one_leg).
    dayPnlUsdt: totalLegsPnl(day),
    dayTakes: day.dual_fill + day.one_leg,
  });
  return {
    smokeMax,
    sizeMax,
    cap: size.cap_usdt,
    unlocked: size.unlocked,
    profile: meter.profile,
    note: size.note,
  };
}

async function saveDay(redis: Redis, day: LegsDayStats): Promise<void> {
  day.updated_at = Date.now();
  await redis.set(`${DAY_KEY_PREFIX}${day.ymd}`, JSON.stringify(day), "EX", 3 * 86400);
}

async function recordOutcome(redis: Redis, outcome: LegsOutcome): Promise<void> {
  await redis.set(LAST_KEY, JSON.stringify(outcome), "EX", 7 * 86400);
  const day = await loadDay(redis, ymdUtc7());
  applyLegsOutcome(day, outcome);
  await saveDay(redis, day);
}

/** Gates for any live legs write. Does not touch guided flags. */
export async function assertLegsLiveAllowed(
  db: pg.Pool,
  redis: Redis,
  quoteUsdt: number,
): Promise<{ smokeMax: number; quoteCap: number; sizeUnlocked: boolean }> {
  const settings = await loadSettings(db);
  if (boolSetting(settings, "midas2_halt", false)) {
    throw new Error("MIDAS 2.0 Halt (setting)");
  }
  const halt = await getMidas2Halt(redis);
  if (halt.halted) {
    throw new Error(`MIDAS 2.0 Halt: ${halt.reason ?? "halt"}`);
  }
  if (!boolSetting(settings, "midas2_live", false)) {
    throw new Error("midas2_live выключен");
  }
  if (!boolSetting(settings, "midas2_spot_execute", false)) {
    throw new Error("midas2_spot_execute выключен");
  }
  const day = await loadDay(redis, ymdUtc7());
  const q = quoteCapFromSettings(settings, day);
  if (!(quoteUsdt > 0) || quoteUsdt > q.cap + 1e-9) {
    throw new Error(
      `legs ntn ${quoteUsdt} > quote cap ${q.cap} (${q.note})`,
    );
  }
  return {
    smokeMax: q.smokeMax,
    quoteCap: q.cap,
    sizeUnlocked: q.unlocked,
  };
}

function assertCore4Pair(buyEx: ExchangeId, sellEx: ExchangeId): void {
  const set = new Set<string>(MIDAS2_CORE4);
  if (!set.has(buyEx) || !set.has(sellEx)) {
    throw new Error("legs только CORE4 (bybit/okx/gate/bingx)");
  }
  if (buyEx === sellEx) {
    throw new Error("buyEx === sellEx");
  }
}

/**
 * Parallel market buy@A + sell@B.
 * On one_leg: hedge residual (sell filled base on buy venue / buy-back on sell venue).
 * Live only when assertLegsLiveAllowed passes — call sites must not bypass.
 */
export async function executeDualLegs(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  intent: LegsIntent,
): Promise<LegsOutcome> {
  assertCore4Pair(intent.buyEx, intent.sellEx);
  await assertLegsLiveAllowed(db, redis, intent.quoteUsdt);

  const settings = await loadSettings(db);
  const iocSetting = boolSetting(settings, "midas2_legs_ioc", false);
  const style: "market" | "ioc" =
    intent.style ??
    (iocSetting &&
    intent.buyLimitPx != null &&
    intent.sellLimitPx != null &&
    intent.buyLimitPx > 0 &&
    intent.sellLimitPx > 0
      ? "ioc"
      : "market");

  const tradeId = intent.tradeId ?? randomUUID();
  const baseAsset = tokenBaseFromSymbol(intent.symbol);
  const limitBuy = intent.buyLimitPx ?? null;
  const limitSell = intent.sellLimitPx ?? null;
  const deadlineMs = Math.max(
    400,
    Math.min(intent.deadlineMs ?? DEFAULT_DEADLINE_MS, 15_000),
  );
  const t0 = Date.now();
  const buyId = makeLegsClientOrderId(tradeId, "b");
  const sellId = makeLegsClientOrderId(tradeId, "s");

  opsLog({
    scope: "midas2",
    message: "legs fire",
    meta: {
      symbol: intent.symbol,
      buyEx: intent.buyEx,
      sellEx: intent.sellEx,
      quoteUsdt: intent.quoteUsdt,
      baseQty: intent.baseQty,
      deadlineMs,
      tradeId,
      style,
      buyLimitPx: limitBuy,
      sellLimitPx: limitSell,
    },
  });

  type LegRes =
    | { ok: true; order: SpotOrder }
    | { ok: false; err: string };

  const buyP =
    style === "ioc"
      ? spotIocBuy(db, masterKey, intent.buyEx, {
          symbol: intent.symbol,
          quoteUsdt: intent.quoteUsdt,
          limitPrice: intent.buyLimitPx!,
          clientOrderId: buyId,
          assumeNew: true,
        })
          .then((order): LegRes => ({ ok: true, order }))
          .catch((e): LegRes => ({ ok: false, err: errMsg(e) }))
      : spotMarketBuy(db, masterKey, intent.buyEx, {
          symbol: intent.symbol,
          quoteUsdt: intent.quoteUsdt,
          clientOrderId: buyId,
        })
          .then((order): LegRes => ({ ok: true, order }))
          .catch((e): LegRes => ({ ok: false, err: errMsg(e) }));

  const sellP =
    style === "ioc"
      ? spotIocSell(db, masterKey, intent.sellEx, {
          symbol: intent.symbol,
          baseQty: intent.baseQty,
          limitPrice: intent.sellLimitPx!,
          clientOrderId: sellId,
          assumeNew: true,
        })
          .then((order): LegRes => ({ ok: true, order }))
          .catch((e): LegRes => ({ ok: false, err: errMsg(e) }))
      : spotMarketSell(db, masterKey, intent.sellEx, {
          symbol: intent.symbol,
          baseQty: intent.baseQty,
          clientOrderId: sellId,
        })
          .then((order): LegRes => ({ ok: true, order }))
          .catch((e): LegRes => ({ ok: false, err: errMsg(e) }));

  const timed = Promise.race([
    Promise.all([buyP, sellP]),
    new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), deadlineMs),
    ),
  ]);

  const raced = await timed;
  let buyRes: LegRes;
  let sellRes: LegRes;

  if (raced === "timeout") {
    if (style === "ioc") {
      await Promise.allSettled([
        spotCancelOrder(db, masterKey, intent.buyEx, intent.symbol, buyId),
        spotCancelOrder(db, masterKey, intent.sellEx, intent.symbol, sellId),
      ]);
    }
    const settled = await Promise.all([buyP, sellP]);
    buyRes = settled[0];
    sellRes = settled[1];
    opsLog({
      level: "warn",
      scope: "midas2",
      message:
        style === "ioc"
          ? "legs deadline exceeded (ioc cancel attempted)"
          : "legs deadline exceeded (market wait continued)",
      meta: { tradeId, deadlineMs, elapsed: Date.now() - t0, style },
    });
  } else {
    buyRes = raced[0];
    sellRes = raced[1];
  }

  const buyOk = buyRes.ok && filledOk(buyRes.order);
  const sellOk = sellRes.ok && filledOk(sellRes.order);
  const elapsed = Date.now() - t0;

  if (buyOk && sellOk && buyRes.ok && sellRes.ok) {
    const dp = dualLegPnl(buyRes.order, sellRes.order, baseAsset);
    const outcome: LegsOutcome = {
      kind: "dual_fill",
      buy: buyRes.order,
      sell: sellRes.order,
      pnl_usdt: dp.pnl,
      fee_est: dp.estimated,
      limit_buy: limitBuy,
      limit_sell: limitSell,
      elapsed_ms: elapsed,
    };
    await recordOutcome(redis, outcome);
    opsLog({
      scope: "midas2",
      message: "legs dual_fill",
      meta: {
        tradeId,
        pnl: outcome.pnl_usdt,
        fee_est: outcome.fee_est,
        elapsed,
        buy_px: buyRes.order.avgPrice,
        sell_px: sellRes.order.avgPrice,
        buy_limit: limitBuy,
        sell_limit: limitSell,
      },
    });
    void import("./telegramOps.js")
      .then(({ notifyMidas2P1 }) =>
        notifyMidas2P1({
          redis,
          title: "dual_fill",
          detail: `${intent.symbol} ${intent.buyEx}→${intent.sellEx} $${intent.quoteUsdt.toFixed(0)} pnl=${outcome.pnl_usdt?.toFixed(2) ?? "—"} ${elapsed}ms`,
          dedupeKey: `dual:${tradeId}`,
          dedupeSec: 60,
        }),
      )
      .catch(() => undefined);
    return outcome;
  }

  if (buyOk && buyRes.ok && !sellOk) {
    const hedge = await hedgeBuyLeg(
      db,
      masterKey,
      intent,
      buyRes.order,
      tradeId,
    );
    const ol = oneLegPnl("buy", buyRes.order, hedge.order, baseAsset);
    const outcome: LegsOutcome = {
      kind: "one_leg",
      filled: "buy",
      order: buyRes.order,
      other_err: sellRes.ok ? "sell_no_fill" : sellRes.err,
      hedge: hedge.order,
      hedge_err: hedge.err,
      pnl_usdt: ol.pnl,
      fee_est: ol.estimated,
      limit_buy: limitBuy,
      limit_sell: limitSell,
      elapsed_ms: Date.now() - t0,
    };
    await recordOutcome(redis, outcome);
    logOneLeg(tradeId, intent, outcome);
    if (!hedge.order) {
      await maybeAutoHalt(redis, `one_leg buy hedge fail: ${hedge.err ?? "?"}`);
    }
    return outcome;
  }

  if (sellOk && sellRes.ok && !buyOk) {
    const hedge = await hedgeSellLeg(
      db,
      masterKey,
      intent,
      sellRes.order,
      tradeId,
    );
    const ol = oneLegPnl("sell", sellRes.order, hedge.order, baseAsset);
    const outcome: LegsOutcome = {
      kind: "one_leg",
      filled: "sell",
      order: sellRes.order,
      other_err: buyRes.ok ? "buy_no_fill" : buyRes.err,
      hedge: hedge.order,
      hedge_err: hedge.err,
      pnl_usdt: ol.pnl,
      fee_est: ol.estimated,
      limit_buy: limitBuy,
      limit_sell: limitSell,
      elapsed_ms: Date.now() - t0,
    };
    await recordOutcome(redis, outcome);
    logOneLeg(tradeId, intent, outcome);
    if (!hedge.order) {
      await maybeAutoHalt(redis, `one_leg sell hedge fail: ${hedge.err ?? "?"}`);
    }
    return outcome;
  }

  const outcome: LegsOutcome = {
    kind: "none",
    buy_err: buyRes.ok ? "buy_no_fill" : buyRes.err,
    sell_err: sellRes.ok ? "sell_no_fill" : sellRes.err,
    limit_buy: limitBuy,
    limit_sell: limitSell,
    elapsed_ms: elapsed,
  };
  await recordOutcome(redis, outcome);
  opsLog({
    level: "warn",
    scope: "midas2",
    message: "legs none",
    meta: { tradeId, ...outcome },
  });
  return outcome;
}

/** R4: one line per one_leg round with per-leg diagnostics. */
function logOneLeg(
  tradeId: string,
  intent: LegsIntent,
  o: Extract<LegsOutcome, { kind: "one_leg" }>,
): void {
  const pnl = o.pnl_usdt;
  opsLog({
    level: pnl != null && pnl < 0 ? "warn" : undefined,
    scope: "midas2",
    message: "legs one_leg",
    meta: {
      tradeId,
      symbol: intent.symbol,
      buyEx: intent.buyEx,
      sellEx: intent.sellEx,
      filled: o.filled,
      failed_leg: o.filled === "buy" ? "sell" : "buy",
      other_err: o.other_err,
      hedge_err: o.hedge_err,
      pnl_usdt: pnl,
      fee_est: o.fee_est,
      filled_px: o.order.avgPrice,
      filled_qty: o.order.filledQty,
      buy_limit: o.limit_buy,
      sell_limit: o.limit_sell,
      elapsed_ms: o.elapsed_ms,
    },
  });
}

async function hedgeBuyLeg(
  db: pg.Pool,
  masterKey: string,
  intent: LegsIntent,
  buy: SpotOrder,
  tradeId: string,
): Promise<{ order: SpotOrder | null; err: string | null }> {
  const qty = buy.filledQty * 0.998;
  if (!(qty > 0)) return { order: null, err: "no_buy_qty" };
  try {
    const order = await spotMarketSell(db, masterKey, intent.buyEx, {
      symbol: intent.symbol,
      baseQty: qty,
      clientOrderId: makeLegsClientOrderId(tradeId, "h"),
    });
    return { order, err: null };
  } catch (e) {
    const msg = errMsg(e);
    opsError("midas2", "legs hedge sell failed", e, {
      exchange: intent.buyEx,
      symbol: intent.symbol,
    });
    return { order: null, err: msg };
  }
}

async function hedgeSellLeg(
  db: pg.Pool,
  masterKey: string,
  intent: LegsIntent,
  sell: SpotOrder,
  tradeId: string,
): Promise<{ order: SpotOrder | null; err: string | null }> {
  // Cover short inventory: buy back approx quote on sell venue.
  const quote =
    sell.cumExecValue > 0
      ? sell.cumExecValue * 1.002
      : intent.quoteUsdt;
  if (!(quote > 0)) return { order: null, err: "no_cover_quote" };
  try {
    const order = await spotMarketBuy(db, masterKey, intent.sellEx, {
      symbol: intent.symbol,
      quoteUsdt: quote,
      clientOrderId: makeLegsClientOrderId(tradeId, "h"),
    });
    return { order, err: null };
  } catch (e) {
    const msg = errMsg(e);
    opsError("midas2", "legs hedge buy failed", e, {
      exchange: intent.sellEx,
      symbol: intent.symbol,
    });
    return { order: null, err: msg };
  }
}

async function maybeAutoHalt(redis: Redis, reason: string): Promise<void> {
  const { enterMidas2Halt } = await import("./legsHalt.js");
  await enterMidas2Halt(redis, reason);
  opsLog({
    level: "error",
    scope: "midas2",
    message: "auto Halt 2.0 after hedge fail",
    meta: { reason: reason.slice(0, 200) },
  });
  void import("./telegramOps.js")
    .then(({ notifyMidas2P0 }) =>
      notifyMidas2P0({
        redis,
        title: "Halt 2.0 · hedge fail",
        detail: reason,
        dedupeKey: `halt:${reason.slice(0, 80)}`,
        dedupeSec: 2 * 3600,
      }),
    )
    .catch(() => undefined);
}

export async function getLegsPublic(
  db: pg.Pool,
  redis: Redis,
): Promise<LegsPublic> {
  const settings = await loadSettings(db);
  const halt = await getMidas2Halt(redis);
  const day = await loadDay(redis, ymdUtc7());
  let last: LegsOutcome | null = null;
  const lastRaw = await redis.get(LAST_KEY);
  if (lastRaw) {
    try {
      last = JSON.parse(lastRaw) as LegsOutcome;
    } catch {
      last = null;
    }
  }
  const q = quoteCapFromSettings(settings, day);
  const legsIoc = boolSetting(settings, "midas2_legs_ioc", false);
  return {
    live_enabled: boolSetting(settings, "midas2_live", false),
    spot_execute: boolSetting(settings, "midas2_spot_execute", false),
    halted: halt.halted || boolSetting(settings, "midas2_halt", false),
    halt_reason: halt.reason,
    smoke_max_usdt: q.smokeMax,
    size_max_usdt: q.sizeMax,
    quote_cap_usdt: q.cap,
    size_unlocked: q.unlocked,
    ship_profile: q.profile,
    legs_ioc: legsIoc,
    day,
    last,
    note: boolSetting(settings, "midas2_live", false)
      ? q.unlocked
        ? `stage7 size ON · cap $${Math.round(q.cap)} · ${q.profile}${legsIoc ? " · ioc" : ""}`
        : `stage3 tiny live ON · smoke $${Math.round(q.smokeMax)} · ${q.profile}${legsIoc ? " · ioc" : ""}`
      : "stage3: live OFF until midas2_live+midas2_spot_execute",
  };
}
