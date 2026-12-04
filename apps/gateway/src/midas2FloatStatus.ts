/**
 * MIDAS 2.0 stage 2 — float gap vs CORE4×7 targets (read-only).
 * Default inv_frac 0.40 (dump-aware SHIP); override via midas2_inv_frac.
 */
import { RedisKeys, type ExchangeId } from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import {
  MIDAS2_CORE4,
  MIDAS2_DEFAULT_ASSETS,
} from "./midas2Shadow.js";

const BANK_DEFAULT = 28_000;
/** Dump-aware SHIP default (was 0.50 in early shadow). */
const INV_FRAC_DEFAULT = 0.4;
const CELL_TOL = 0.1;
const CASH_TOL = 0.05;

/** Cold residual check only — not live / not equalize. */
const SATELLITES = [
  "bitunix",
  "coinw",
  "phemex",
  "xt",
  "blofin",
] as const;

const VENUE_HIST_KEY = "midas2:venue_equity_hist";
const HIST_MAX_MS = 26 * 3600_000;
const HIST_MAX_N = 96; // ~24h if polled every 15m; denser if float API polled often
const SPARK_N = 24;

export type FloatCell = {
  venue: ExchangeId;
  asset: string;
  target_usdt: number;
  actual_usdt: number;
  delta_usdt: number;
  ok: boolean;
};

export type FloatCashRow = {
  venue: ExchangeId;
  target_usdt: number;
  actual_usdt: number;
  delta_usdt: number;
  ok: boolean;
};

export type FloatAssetUi = {
  asset: string;
  usdt: number;
  target_usdt: number;
  fill_pct: number;
  ok: boolean;
};

/** Per-CORE4 glance row for pulpit tiles (UI 2.4). */
export type FloatVenueUi = {
  venue: ExchangeId;
  role: "core4";
  health_hint: "ok" | "gap" | "empty";
  cash_usdt: number;
  cash_target_usdt: number;
  cash_delta_usdt: number;
  cash_ok: boolean;
  inv_usdt: number;
  inv_target_usdt: number;
  inv_pct: number;
  equity_usdt: number;
  equity_delta_24h_usdt: number | null;
  equity_delta_24h_pct: number | null;
  spark: number[];
  assets: FloatAssetUi[];
  cells_ok: number;
  cells_total: number;
  ready: boolean;
  /** W3: ws | rest | rest_safety | mock */
  balance_source?: string | null;
};

export type FloatStatusPublic = {
  bank_usdt: number;
  inv_frac: number;
  cell_target_usdt: number;
  cash_target_usdt: number;
  assets: string[];
  venues: string[];
  cash: FloatCashRow[];
  cells: FloatCell[];
  venues_ui: FloatVenueUi[];
  satellite_usdt: Record<string, number>;
  satellites_enabled: boolean;
  summary: {
    cells_ok: number;
    cells_total: number;
    cash_ok: number;
    inv_actual_usdt: number;
    cash_actual_usdt: number;
    inv_pct_bank: number;
    satellite_total_usdt: number;
    ready: boolean;
  };
};

type BalRow = {
  asset?: string;
  usdt_value?: number;
  free?: number;
  total?: number;
  rate_degraded?: boolean;
};

function midFromBookRaw(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as {
      bid?: number;
      ask?: number;
      bids?: unknown[];
      asks?: unknown[];
    };
    const topBid = Number(j.bid);
    const topAsk = Number(j.ask);
    if (topBid > 0 && topAsk > 0) return (topBid + topAsk) / 2;
    const b0 = j.bids?.[0];
    const a0 = j.asks?.[0];
    const bid = Array.isArray(b0)
      ? Number(b0[0])
      : Number((b0 as { price?: number } | undefined)?.price);
    const ask = Array.isArray(a0)
      ? Number(a0[0])
      : Number((a0 as { price?: number } | undefined)?.price);
    if (bid > 0 && ask > 0) return (bid + ask) / 2;
    if (bid > 0) return bid;
    if (ask > 0) return ask;
    return null;
  } catch {
    return null;
  }
}

/** Prefer Bybit mid; fall back across CORE4 so float never shows $0 with qty. */
async function loadAssetMids(
  redis: Redis,
  assets: string[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const asset of assets) {
    for (const ex of MIDAS2_CORE4) {
      const mid = midFromBookRaw(
        await redis.get(RedisKeys.book(ex, `${asset}/USDT`)),
      );
      if (mid != null && mid > 0) {
        out[asset] = mid;
        break;
      }
    }
  }
  return out;
}

type HistPoint = { t: number; e: number };
type VenueHistMap = Record<string, HistPoint[]>;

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

async function loadSettings(db: pg.Pool): Promise<Map<string, unknown>> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  return new Map(rows.map((r) => [r.key, r.value_json]));
}

async function venueAssets(
  redis: Redis,
  venue: string,
  mids: Record<string, number> = {},
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const raw = await redis.get(`balances:${venue}`);
  if (!raw) return out;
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
      const free = Number(row.free);
      const total = Number(row.total);
      const reported = Number(row.usdt_value);
      const qty =
        Number.isFinite(free) && free > 0
          ? free
          : Number.isFinite(total) && total > 0
            ? total
            : 0;

      if (asset === "USDT") {
        // Available cash — free USDT (not locked, not alt MTM)
        const cash =
          Number.isFinite(free) && free >= 0
            ? free
            : Number.isFinite(reported)
              ? reported
              : Number.isFinite(total)
                ? total
                : 0;
        out.set(asset, cash);
        continue;
      }

      // Honest MTM: prefer worker mark; if rate missing/0, mark with book mid × qty
      if (Number.isFinite(reported) && reported >= 0.01 && !row.rate_degraded) {
        out.set(asset, reported);
      } else if (qty > 0 && mids[asset] && mids[asset]! > 0) {
        out.set(asset, qty * mids[asset]!);
      } else if (Number.isFinite(reported) && reported > 0) {
        out.set(asset, reported);
      } else {
        out.set(asset, 0);
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

async function loadVenueHist(redis: Redis): Promise<VenueHistMap> {
  const raw = await redis.get(VENUE_HIST_KEY);
  if (!raw) return {};
  try {
    const j = JSON.parse(raw) as VenueHistMap;
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}

function pruneAndPush(
  hist: HistPoint[],
  equity: number,
  now: number,
): HistPoint[] {
  const next = hist.filter((p) => now - p.t <= HIST_MAX_MS);
  const last = next[next.length - 1];
  // ~5 min cadence even if UI polls faster
  if (!last || now - last.t >= 5 * 60_000) {
    next.push({ t: now, e: equity });
  } else {
    next[next.length - 1] = { t: now, e: equity };
  }
  return next.length > HIST_MAX_N ? next.slice(-HIST_MAX_N) : next;
}

function delta24h(hist: HistPoint[], equity: number, now: number): {
  usdt: number | null;
  pct: number | null;
} {
  if (!hist.length) return { usdt: null, pct: null };
  const cutoff = now - 24 * 3600_000;
  let base = hist[0]!;
  for (const p of hist) {
    if (p.t <= cutoff) base = p;
    else break;
  }
  // need at least ~1h of history before showing a delta
  if (now - base.t < 3600_000) return { usdt: null, pct: null };
  const usdt = round2(equity - base.e);
  const pct = base.e > 1 ? round2((usdt / base.e) * 100) : null;
  return { usdt, pct };
}

function sparkFrom(hist: HistPoint[]): number[] {
  if (hist.length < 2) return [];
  const slice =
    hist.length <= SPARK_N ? hist : hist.slice(hist.length - SPARK_N);
  return slice.map((p) => round2(p.e));
}

export async function getMidas2FloatStatus(
  db: pg.Pool,
  redis: Redis,
): Promise<FloatStatusPublic> {
  const settings = await loadSettings(db);
  const bank = numSetting(settings, "midas2_bank_usdt", BANK_DEFAULT);
  let invFrac = numSetting(settings, "midas2_inv_frac", INV_FRAC_DEFAULT);
  if (!(invFrac > 0 && invFrac < 1)) invFrac = INV_FRAC_DEFAULT;
  const assets = assetsFromSettings(settings);
  const invBudget = bank * invFrac;
  const cashBudget = bank * (1 - invFrac);
  const nCells = MIDAS2_CORE4.length * assets.length;
  const cellTarget = nCells ? invBudget / nCells : 0;
  const cashTarget = cashBudget / MIDAS2_CORE4.length;
  const invTargetPerVenue = invBudget / MIDAS2_CORE4.length;

  const cash: FloatCashRow[] = [];
  const cells: FloatCell[] = [];
  const venues_ui: FloatVenueUi[] = [];
  let invActual = 0;
  let cashActual = 0;
  let cellsOk = 0;
  let cashOk = 0;

  const now = Date.now();
  const histMap = await loadVenueHist(redis);
  const nextHist: VenueHistMap = { ...histMap };
  const mids = await loadAssetMids(redis, assets);
  let sourceHash: Record<string, string> = {};
  try {
    sourceHash = await redis.hgetall(RedisKeys.balanceSources);
  } catch {
    sourceHash = {};
  }

  for (const venue of MIDAS2_CORE4) {
    const m = await venueAssets(redis, venue, mids);
    const usdt = m.get("USDT") ?? 0;
    cashActual += usdt;
    const cOk = Math.abs(usdt - cashTarget) <= cashTarget * CASH_TOL + 1;
    if (cOk) cashOk += 1;
    cash.push({
      venue,
      target_usdt: round2(cashTarget),
      actual_usdt: round2(usdt),
      delta_usdt: round2(cashTarget - usdt),
      ok: cOk,
    });

    let venueInv = 0;
    let venueCellsOk = 0;
    const assetUi: FloatAssetUi[] = [];
    for (const asset of assets) {
      const actual = m.get(asset) ?? 0;
      venueInv += actual;
      invActual += actual;
      const ok = Math.abs(actual - cellTarget) <= cellTarget * CELL_TOL + 1;
      if (ok) {
        cellsOk += 1;
        venueCellsOk += 1;
      }
      cells.push({
        venue,
        asset,
        target_usdt: round2(cellTarget),
        actual_usdt: round2(actual),
        delta_usdt: round2(cellTarget - actual),
        ok,
      });
      const fill =
        cellTarget > 0
          ? Math.max(0, Math.min(200, (actual / cellTarget) * 100))
          : actual > 0
            ? 100
            : 0;
      assetUi.push({
        asset,
        usdt: round2(actual),
        target_usdt: round2(cellTarget),
        fill_pct: round2(fill),
        ok,
      });
    }

    const equity = usdt + venueInv;
    const invPct = equity > 1 ? (venueInv / equity) * 100 : 0;
    const venueReady = cOk && venueCellsOk === assets.length;
    let health_hint: FloatVenueUi["health_hint"] = "gap";
    if (venueReady) health_hint = "ok";
    else if (equity < 1) health_hint = "empty";

    const hist = pruneAndPush(histMap[venue] ?? [], equity, now);
    nextHist[venue] = hist;
    const d = delta24h(hist, equity, now);

    venues_ui.push({
      venue,
      role: "core4",
      health_hint,
      cash_usdt: round2(usdt),
      cash_target_usdt: round2(cashTarget),
      cash_delta_usdt: round2(cashTarget - usdt),
      cash_ok: cOk,
      inv_usdt: round2(venueInv),
      inv_target_usdt: round2(invTargetPerVenue),
      inv_pct: round2(invPct),
      equity_usdt: round2(equity),
      equity_delta_24h_usdt: d.usdt,
      equity_delta_24h_pct: d.pct,
      spark: sparkFrom(hist),
      assets: assetUi,
      cells_ok: venueCellsOk,
      cells_total: assets.length,
      ready: venueReady,
      balance_source: sourceHash[venue] ?? null,
    });
  }

  try {
    await redis.set(VENUE_HIST_KEY, JSON.stringify(nextHist), "EX", 48 * 3600);
  } catch {
    /* non-fatal */
  }

  const satellite_usdt: Record<string, number> = {};
  let satTotal = 0;
  for (const v of SATELLITES) {
    const m = await venueAssets(redis, v, mids);
    const u = m.get("USDT") ?? 0;
    satellite_usdt[v] = round2(u);
    satTotal += u;
  }

  const ready =
    cellsOk === cells.length &&
    cashOk === cash.length &&
    satTotal < 50;

  const bankOnCore = cashActual + invActual;
  const invPctBank = bankOnCore > 1 ? (invActual / bankOnCore) * 100 : 0;

  return {
    bank_usdt: bank,
    inv_frac: invFrac,
    cell_target_usdt: round2(cellTarget),
    cash_target_usdt: round2(cashTarget),
    assets,
    venues: [...MIDAS2_CORE4],
    cash,
    cells,
    venues_ui,
    satellite_usdt,
    satellites_enabled: false,
    summary: {
      cells_ok: cellsOk,
      cells_total: cells.length,
      cash_ok: cashOk,
      inv_actual_usdt: round2(invActual),
      cash_actual_usdt: round2(cashActual),
      inv_pct_bank: round2(invPctBank),
      satellite_total_usdt: round2(satTotal),
      ready,
    },
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
