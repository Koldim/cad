/**
 * Recover stranded alt inventory → USDT when a guided round fails mid-flight
 * (deposit arrived but sell never ran, or buy filled but withdraw lied / raced).
 * Also: periodic idle sweep of alts ≥ minUsdt not tied to an in_progress round.
 */
import { RedisKeys, type ExchangeId, type ExecutedTrade } from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { opsError, opsLog } from "./opsLog.js";
import { spotMarketSell } from "./spot/index.js";
import { forceBalancePoll, readAggregate } from "./trades.js";
import {
  walletEnsureBingxSpotAsset,
  walletEnsureBlofinSpotAsset,
} from "./wallet/index.js";

const SWEEP_LOCK = "cad:inventory_sweep_lock";
const SWEEP_MIN_USDT = 5;
/** Don’t sell dust / fee crumbs. */
const MIN_SELL_USDT = 3;
/** Manual lever: sell even small leftovers / zero-marked rates. */
const MANUAL_MIN_USDT = 0.5;

const MIDAS2_CORE4 = new Set(["bybit", "okx", "gate", "bingx"]);
const MIDAS2_DEFAULT_ASSETS = [
  "WLD",
  "INJ",
  "TIA",
  "STX",
  "NEAR",
  "SAND",
  "OP",
];

/**
 * CORE4×midas2 assets are intentional Legs float — never idle-sweep them.
 * Settings may extend the asset list; defaults always protected (fail-closed).
 */
async function midas2FloatProtectKeys(db: pg.Pool): Promise<Set<string>> {
  let assets = [...MIDAS2_DEFAULT_ASSETS];
  try {
    const { rows } = await db.query<{ value_json: unknown }>(
      `SELECT value_json FROM app_settings WHERE key = 'midas2_assets' LIMIT 1`,
    );
    const raw = rows[0]?.value_json;
    if (Array.isArray(raw)) {
      const a = raw.map((x) => String(x).toUpperCase()).filter(Boolean);
      if (a.length) assets = a;
    }
  } catch {
    /* keep defaults */
  }
  const out = new Set<string>();
  for (const ex of MIDAS2_CORE4) {
    for (const asset of assets) {
      out.add(`${ex}:${asset}`);
    }
  }
  return out;
}

function freeAssetQty(
  agg: Awaited<ReturnType<typeof readAggregate>>,
  exchange: ExchangeId,
  asset: string,
): { free: number; usdtValue: number } {
  const ex = agg?.exchanges?.[exchange];
  if (!ex) return { free: 0, usdtValue: 0 };
  const row = ex.assets?.find(
    (a) => a.asset.toUpperCase() === asset.toUpperCase(),
  );
  if (!row) return { free: 0, usdtValue: 0 };
  return {
    free: Math.max(0, Number(row.free) || 0),
    usdtValue: Math.max(0, Number(row.usdt_value) || 0),
  };
}

/** When balance-worker marks usdt_value=0 (missing rate), use book mid. */
async function estimateUsdtValue(
  redis: Redis,
  exchange: ExchangeId,
  asset: string,
  free: number,
  reportedUsdt: number,
): Promise<number> {
  if (reportedUsdt >= 0.01) return reportedUsdt;
  if (!(free > 0)) return 0;
  const symbol = `${asset.toUpperCase()}/USDT`;
  try {
    const raw = await redis.get(RedisKeys.book(exchange, symbol));
    if (!raw) return reportedUsdt;
    const book = JSON.parse(raw) as {
      bid?: number;
      ask?: number;
      bids?: Array<{ price: number }>;
      asks?: Array<{ price: number }>;
    };
    const bid =
      Number(book.bid) ||
      Number(book.bids?.[0]?.price) ||
      0;
    const ask =
      Number(book.ask) ||
      Number(book.asks?.[0]?.price) ||
      0;
    const mid =
      bid > 0 && ask > 0 ? (bid + ask) / 2 : bid > 0 ? bid : ask;
    if (!(mid > 0)) return reportedUsdt;
    return free * mid;
  } catch {
    return reportedUsdt;
  }
}

function clientRecoverId(kind: string, exchange: string, asset: string): string {
  return `rcv${kind}${exchange.slice(0, 2)}${asset.slice(0, 4)}${Date.now()}`
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 36);
}

export type RecoverSellResult = {
  exchange: ExchangeId;
  asset: string;
  sold: boolean;
  qty: number;
  usdtApprox: number;
  reason?: string;
};

/** Market-sell free base on one venue (BingX: Fund→Spot first). */
export async function sellFreeAltOnExchange(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  exchange: ExchangeId;
  asset: string;
  /** Prefer this qty cap (e.g. buy fill); otherwise sell all free. */
  maxQty?: number | null;
  minUsdt?: number;
  tag?: string;
}): Promise<RecoverSellResult> {
  const {
    db,
    redis,
    masterKey,
    userId,
    exchange,
    asset,
    maxQty,
    minUsdt = MIN_SELL_USDT,
    tag = "recover",
  } = params;
  const symbol = `${asset.toUpperCase()}/USDT`;
  const base: RecoverSellResult = {
    exchange,
    asset: asset.toUpperCase(),
    sold: false,
    qty: 0,
    usdtApprox: 0,
  };

  try {
    // Defense in depth: sweep/ops must never liquidate intentional CORE4 float.
    // Guided recover (tag=recover) may still sell a stuck midas2 leg.
    if (tag === "sweep" || tag === "ops") {
      const protect = await midas2FloatProtectKeys(db);
      if (protect.has(`${exchange}:${asset.toUpperCase()}`)) {
        return { ...base, reason: "midas2 float protect" };
      }
    }

    const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
    let agg = await forceBalancePoll(redis, userId, prevTaken);
    let { free, usdtValue } = freeAssetQty(agg, exchange, asset);
    usdtValue = await estimateUsdtValue(redis, exchange, asset, free, usdtValue);

    // Spot free may be 0 while Fund still holds the deposit — always try move.
    if (exchange === "bingx" || exchange === "blofin") {
      try {
        const need = Math.max(free, maxQty ?? 0, 1e-8);
        if (exchange === "bingx") {
          await walletEnsureBingxSpotAsset(db, masterKey, asset, need);
        } else {
          await walletEnsureBlofinSpotAsset(db, masterKey, asset, need);
        }
        agg = await forceBalancePoll(redis, userId, agg?.taken_at ?? 0);
        ({ free, usdtValue } = freeAssetQty(agg, exchange, asset));
        usdtValue = await estimateUsdtValue(
          redis,
          exchange,
          asset,
          free,
          usdtValue,
        );
      } catch (err) {
        const label = exchange === "bingx" ? "fund→spot" : "funding→spot";
        return {
          ...base,
          reason:
            err instanceof Error
              ? `${exchange} ${label}: ${err.message}`
              : `${exchange} ${label} failed`,
        };
      }
    }

    let qty = free * 0.998;
    if (maxQty != null && maxQty > 0) qty = Math.min(qty, maxQty);
    if (!(qty > 0) || usdtValue < minUsdt) {
      return {
        ...base,
        reason:
          usdtValue < minUsdt
            ? `below min $${minUsdt} (have ~$${usdtValue.toFixed(2)})`
            : "zero free",
      };
    }

    const order = await spotMarketSell(db, masterKey, exchange, {
      symbol,
      baseQty: qty,
      clientOrderId: clientRecoverId(tag, exchange, asset),
    });
    const filled = order.filledQty || 0;
    const approx =
      filled > 0
        ? filled * (order.avgPrice || usdtValue / Math.max(free, 1e-9))
        : 0;
    opsLog({
      scope: "inventory",
      message: "recover sell ok",
      exchange,
      symbol,
      meta: {
        qty: filled,
        usdtApprox: approx,
        tag,
        rawStatus: order.rawStatus,
      },
    });
    return {
      exchange,
      asset: asset.toUpperCase(),
      sold: filled > 0,
      qty: filled,
      usdtApprox: approx,
      reason: filled > 0 ? undefined : `sell ${order.rawStatus}`,
    };
  } catch (err) {
    opsError("inventory", "recover sell failed", err, {
      exchange,
      symbol,
      meta: { asset, tag },
    });
    return {
      ...base,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * After a failed/abandoned guided round: sell leftover base on buy and/or sell
 * venue if value is material (≥ minUsdt or ≥ half fill).
 */
export async function recoverTradeStuckInventory(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  trade: ExecutedTrade;
  minUsdt?: number;
}): Promise<RecoverSellResult[]> {
  const { db, redis, masterKey, trade, minUsdt = MIN_SELL_USDT } = params;
  const asset = (trade.symbol.split("/")[0] ?? "").toUpperCase();
  if (!asset || asset === "USDT") return [];

  const fillQty = Number(trade.buy_fill_qty) || 0;
  const alreadySold =
    (trade.legs?.sell?.qty ?? 0) > 0 || (trade.legs?.unwind?.qty ?? 0) > 0;
  if (alreadySold && trade.status === "completed") return [];

  const results: RecoverSellResult[] = [];
  const venues: ExchangeId[] = [];
  for (const ex of [trade.buy_exchange, trade.sell_exchange] as ExchangeId[]) {
    if (ex && !venues.includes(ex)) venues.push(ex);
  }

  const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
  const agg = await forceBalancePoll(redis, trade.user_id, prevTaken);

  for (const exchange of venues) {
    const { free, usdtValue } = freeAssetQty(agg, exchange, asset);
    const halfFill = fillQty > 0 && free >= fillQty * 0.45;
    if (!(usdtValue >= minUsdt || halfFill)) continue;

    const r = await sellFreeAltOnExchange({
      db,
      redis,
      masterKey,
      userId: trade.user_id,
      exchange,
      asset,
      maxQty: fillQty > 0 ? fillQty * 1.05 : null,
      minUsdt: halfFill ? Math.min(minUsdt, 1) : minUsdt,
      tag: "trade",
    });
    results.push(r);
  }

  if (results.some((r) => r.sold)) {
    opsLog({
      scope: "inventory",
      message: "trade leftover recovered",
      tradeId: trade.id,
      symbol: trade.symbol,
      meta: {
        results: results.map((r) => ({
          exchange: r.exchange,
          sold: r.sold,
          qty: r.qty,
          usdt: r.usdtApprox,
          reason: r.reason,
        })),
      },
    });
  }
  return results;
}

type IdleAlt = {
  exchange: ExchangeId;
  asset: string;
  free: number;
  usdtValue: number;
};

/**
 * Sell idle alts (≥ minUsdt) that are not the working inventory of an
 * in_progress guided round.
 */
export async function sweepIdleAltInventory(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  minUsdt?: number;
}): Promise<RecoverSellResult[]> {
  const { db, redis, masterKey, userId, minUsdt = SWEEP_MIN_USDT } = params;

  const got = await redis.set(SWEEP_LOCK, String(Date.now()), "EX", 120, "NX");
  if (got !== "OK") return [];

  try {
    const { rows: active } = await db.query<{
      buy_exchange: string;
      sell_exchange: string;
      symbol: string;
    }>(
      `SELECT buy_exchange, sell_exchange, symbol
       FROM executed_trades
       WHERE status = 'in_progress' AND kind = 'guided' AND mode = 'live'`,
    );
    const protectedKeys = new Set<string>();
    for (const t of active) {
      const asset = (t.symbol.split("/")[0] ?? "").toUpperCase();
      if (!asset) continue;
      protectedKeys.add(`${t.buy_exchange}:${asset}`);
      protectedKeys.add(`${t.sell_exchange}:${asset}`);
    }
    for (const k of await midas2FloatProtectKeys(db)) {
      protectedKeys.add(k);
    }

    const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
    const agg = await forceBalancePoll(redis, userId, prevTaken);
    if (!agg?.exchanges) return [];

    const targets: IdleAlt[] = [];
    for (const [exchange, ex] of Object.entries(agg.exchanges)) {
      for (const a of ex.assets ?? []) {
        const asset = (a.asset ?? "").toUpperCase();
        if (!asset || asset === "USDT") continue;
        const free = Math.max(0, Number(a.free) || 0);
        if (!(free > 0)) continue;
        if (protectedKeys.has(`${exchange}:${asset}`)) continue;
        const reported = Math.max(0, Number(a.usdt_value) || 0);
        const usdtValue = await estimateUsdtValue(
          redis,
          exchange as ExchangeId,
          asset,
          free,
          reported,
        );
        if (usdtValue < minUsdt) continue;
        targets.push({
          exchange: exchange as ExchangeId,
          asset,
          free,
          usdtValue,
        });
      }
    }

    const out: RecoverSellResult[] = [];
    for (const t of targets) {
      const r = await sellFreeAltOnExchange({
        db,
        redis,
        masterKey,
        userId,
        exchange: t.exchange,
        asset: t.asset,
        minUsdt,
        tag: "sweep",
      });
      out.push(r);
    }
    if (out.some((r) => r.sold)) {
      opsLog({
        scope: "inventory",
        message: "idle alt sweep done",
        meta: {
          sold: out.filter((r) => r.sold).map((r) => ({
            exchange: r.exchange,
            asset: r.asset,
            usdt: r.usdtApprox,
          })),
        },
      });
    }
    return out;
  } catch (err) {
    opsError("inventory", "idle sweep failed", err, {});
    return [];
  }
}

/**
 * Operator lever: sell idle alts → USDT now (bypasses periodic sweep lock).
 * Protects in_progress guided inventory. Uses book mid when rate is missing.
 */
export async function liquidateIdleAltsManual(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  minUsdt?: number;
}): Promise<{
  results: RecoverSellResult[];
  sold_n: number;
  usdt_approx: number;
}> {
  const {
    db,
    redis,
    masterKey,
    userId,
    minUsdt = MANUAL_MIN_USDT,
  } = params;

  // Steal/refresh lock so manual always runs even if tick holds NX.
  await redis.del(SWEEP_LOCK);
  const results = await sweepIdleAltInventory({
    db,
    redis,
    masterKey,
    userId,
    minUsdt,
  });
  const sold = results.filter((r) => r.sold);
  return {
    results,
    sold_n: sold.length,
    usdt_approx: sold.reduce((s, r) => s + r.usdtApprox, 0),
  };
}
