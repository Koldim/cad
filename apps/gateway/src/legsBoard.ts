/**
 * Legs 2.0 board edges for Operator Shell «Рынок».
 * Same CORE4×top7 / shipNet / traj / live floor as legsTick — read-only.
 */
import {
  RedisKeys,
  tokenBaseFromSymbol,
  type ExchangeId,
  type SpreadRow,
} from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import {
  MIDAS2_CORE4,
  MIDAS2_DEFAULT_ASSETS,
} from "./midas2Shadow.js";
import {
  SHIP_WIDE_FLOOR,
  shipLegsParams,
  shipLiveEffectiveFloor,
  shipNetNoRail,
  shipTrajOk,
} from "./midas2ShipPack.js";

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

function venueFastScore(buy: string, sell: string): number {
  const leg = (ex: string): number => {
    if (ex === "bybit" || ex === "bingx") return 2;
    if (ex === "okx") return 1;
    return 0;
  };
  let score = leg(buy) + leg(sell);
  if (buy === "gate" || sell === "gate") score -= 1;
  return score;
}

export type LegsBoardEdge = {
  id: string;
  symbol: string;
  asset: string;
  buy: ExchangeId;
  sell: ExchangeId;
  nr: number;
  book: "careful" | "wide";
  floor: number;
  live_need: number;
  traj_ok: boolean;
  /** Passes traj + live_need — Legs may fire if inv/cash ok. */
  live_ok: boolean;
  has_gate: boolean;
  fast_score: number;
  why: string | null;
};

export type LegsBoardPublic = {
  edges: LegsBoardEdge[];
  regime: string;
  live_min_nr: number;
  live_buf: number;
  careful_floor: number;
  wide_floor: number;
  as_of: number;
};

export async function getLegsBoardEdges(
  db: pg.Pool,
  redis: Redis,
): Promise<LegsBoardPublic> {
  const settings = await loadSettings(db);
  const regime = await loadRegimeName(redis);
  const careful = shipLegsParams(regime);
  const liveBuf = numSetting(settings, "midas2_legs_live_edge_buffer_pct", 0.1);
  const liveMinNr = numSetting(settings, "midas2_legs_live_min_nr", 0.4);
  const assets = new Set(assetsFromSettings(settings));
  const coreSet = new Set<string>(MIDAS2_CORE4);
  const quoteCap = numSetting(settings, "midas2_smoke_max_usdt", 150);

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

  const edges: LegsBoardEdge[] = [];
  for (const s of spreads) {
    if (!coreSet.has(s.buy_exchange) || !coreSet.has(s.sell_exchange)) continue;
    const asset = tokenBaseFromSymbol(s.symbol);
    if (!assets.has(asset)) continue;
    if (s.thin || s.stale) continue;
    const nr = shipNetNoRail(s, Math.min(careful.ntn, quoteCap));
    let book: "careful" | "wide" | null = null;
    let floor = 0;
    if (nr >= careful.floor) {
      book = "careful";
      floor = careful.floor;
    } else if (nr >= SHIP_WIDE_FLOOR) {
      book = "wide";
      floor = SHIP_WIDE_FLOOR;
    }
    if (!book) continue;

    const live_need = shipLiveEffectiveFloor({
      bookFloor: floor,
      liveBufferPct: liveBuf,
      liveMinNr,
    });
    const traj_ok = shipTrajOk(s, floor);
    const live_ok = traj_ok && nr + 1e-12 >= live_need;
    let why: string | null = null;
    if (!traj_ok) why = "traj";
    else if (!live_ok) why = `need ≥${live_need.toFixed(2)}`;

    edges.push({
      id: s.id,
      symbol: s.symbol,
      asset,
      buy: s.buy_exchange as ExchangeId,
      sell: s.sell_exchange as ExchangeId,
      nr,
      book,
      floor,
      live_need,
      traj_ok,
      live_ok,
      has_gate: s.buy_exchange === "gate" || s.sell_exchange === "gate",
      fast_score: venueFastScore(s.buy_exchange, s.sell_exchange),
      why,
    });
  }

  edges.sort((a, b) => {
    if (a.live_ok !== b.live_ok) return a.live_ok ? -1 : 1;
    return b.nr - a.nr;
  });

  return {
    edges: edges.slice(0, 40),
    regime,
    live_min_nr: liveMinNr,
    live_buf: liveBuf,
    careful_floor: careful.floor,
    wide_floor: SHIP_WIDE_FLOOR,
    as_of: Date.now(),
  };
}
