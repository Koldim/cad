/**
 * AP5 — burn Halt, route cooldowns, post-buy edge abort.
 */
import {
  RedisKeys,
  parseAutopilotMode,
  parseAutopilotPolicy,
  tokenBaseFromSymbol,
  type AutopilotMode,
  type ExecutedTrade,
} from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { audit } from "./db.js";
import { opsLog } from "./opsLog.js";
import { cancelAllVetoPending, type CadProcess } from "./autopilotProcesses.js";

const COOLDOWN_PREFIX = "autopilot:cooldown:";
const HALT_KEY = "autopilot:halt";
const BURN_KEY = "autopilot:burn_window";

export type HaltInfo = {
  reason: string;
  at: number;
  burn_usdt?: number;
  abort_rate?: number;
  na_count?: number;
};

export type BurnWindow = {
  started_at: number;
  burn_usdt: number;
  abort_n: number;
  started_n: number;
  na_n: number;
};

function numSetting(map: Map<string, unknown>, key: string, d: number): number {
  const n = Number(map.get(key));
  return Number.isFinite(n) ? n : d;
}

export function routeCooldownKey(
  asset: string,
  buy: string,
  sell: string,
): string {
  return `${asset.toUpperCase()}|${buy.toLowerCase()}|${sell.toLowerCase()}`;
}

export async function isRouteOnCooldown(
  redis: Redis,
  key: string,
): Promise<boolean> {
  const ttl = await redis.ttl(`${COOLDOWN_PREFIX}${key}`);
  return ttl > 0;
}

export async function setRouteCooldown(
  redis: Redis,
  key: string,
  ttlMs: number,
  reason: string,
): Promise<void> {
  const sec = Math.max(1, Math.ceil(ttlMs / 1000));
  await redis.set(
    `${COOLDOWN_PREFIX}${key}`,
    JSON.stringify({ reason, at: Date.now() }),
    "EX",
    sec,
  );
}

async function readBurn(redis: Redis): Promise<BurnWindow> {
  const raw = await redis.get(BURN_KEY);
  if (raw) {
    try {
      return JSON.parse(raw) as BurnWindow;
    } catch {
      /* fallthrough */
    }
  }
  return {
    started_at: Date.now(),
    burn_usdt: 0,
    abort_n: 0,
    started_n: 0,
    na_n: 0,
  };
}

async function writeBurn(redis: Redis, w: BurnWindow): Promise<void> {
  await redis.set(BURN_KEY, JSON.stringify(w), "EX", 86_400);
}

export async function getHaltInfo(redis: Redis): Promise<HaltInfo | null> {
  const raw = await redis.get(HALT_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HaltInfo;
  } catch {
    return null;
  }
}

export async function clearHalt(redis: Redis): Promise<void> {
  // Leaving Halt must reset burn counters — otherwise the next tick
  // re-trips maybeTriggerBurnHalt on the same na_n / burn_usdt.
  await redis.del(HALT_KEY);
  await redis.del(BURN_KEY);
}

async function upsertMode(
  db: pg.Pool,
  mode: AutopilotMode,
  userId: string | null,
): Promise<void> {
  await db.query(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
     VALUES ('autopilot_mode', $1::jsonb, $2, now())
     ON CONFLICT (key) DO UPDATE SET
       value_json = EXCLUDED.value_json,
       updated_by = COALESCE(EXCLUDED.updated_by, app_settings.updated_by),
       updated_at = now()`,
    [JSON.stringify(mode), userId],
  );
}

export async function enterHalt(
  db: pg.Pool,
  redis: Redis,
  info: HaltInfo,
  userId: string | null,
): Promise<void> {
  await redis.set(HALT_KEY, JSON.stringify(info), "EX", 7 * 86_400);
  await upsertMode(db, "halt", userId);
  await redis.set("autopilot:mode", "halt");
  const n = await cancelAllVetoPending(redis);
  await audit(db, userId, "autopilot_halt", { ...info, cancelled_veto: n });
  opsLog({
    scope: "autopilot",
    message: `halt · ${info.reason}`,
    meta: { ...info, cancelled_veto: n },
  });
  void import("./telegramOps.js")
    .then(({ notifyHaltP0 }) =>
      notifyHaltP0({
        redis,
        reason: info.reason,
        burn_usdt: info.burn_usdt,
        na_n: info.na_count,
      }),
    )
    .catch(() => {
      /* telegram optional */
    });
}

/** Record terminal outcome for an autopilot process → cooldown + burn counters. */
export async function recordAutopilotOutcome(params: {
  db: pg.Pool;
  redis: Redis;
  trade: ExecutedTrade;
  settings: Map<string, unknown>;
  source: "autopilot" | "manual";
  /** CHAMPION book from process meta (careful|risky). */
  book?: "careful" | "risky" | null;
}): Promise<void> {
  if (params.source !== "autopilot") return;
  const { trade, redis, settings, db } = params;
  const asset = tokenBaseFromSymbol(trade.symbol);
  const key = routeCooldownKey(asset, trade.buy_exchange, trade.sell_exchange);
  const baseCd = numSetting(settings, "autopilot_cooldown_base_ms", 1_800_000);
  const reentryCd = numSetting(settings, "autopilot_reentry_cooldown_ms", 0);
  const championOn =
    settings.get("autopilot_champion_enabled") === true ||
    settings.get("autopilot_champion_enabled") === "true";
  const burn = await readBurn(redis);
  burn.started_n += 1;

  const pnlRaw = Number(trade.realized_pnl_usdt) || 0;
  const notional = Math.max(0, Number(trade.notional_usdt) || 0);
  // Cap burn contribution. Bad unwind math (base qty treated as quote)
  // must not Halt the whole session on a phantom loss.
  const burnCap = Math.max(25, notional * 1.5);
  const pnlBurn =
    pnlRaw < 0 ? Math.min(Math.abs(pnlRaw), burnCap) : 0;
  const pnl = pnlRaw;
  const state = trade.guided_state ?? "";
  const status = trade.status;

  let ttl = 0;
  let reason = "ok";

  if (status === "completed" && pnl >= 0) {
    reason = "win";
  } else if (status === "completed" && pnl < 0) {
    burn.burn_usdt += pnlBurn;
    ttl = baseCd;
    reason = "loss";
  } else if (
    state.includes("abort") ||
    status === "abandoned" ||
    state === "aborted_unwound"
  ) {
    burn.abort_n += 1;
    if (pnl < 0) burn.burn_usdt += pnlBurn;
    ttl = Math.round(baseCd * 1.5);
    reason = trade.notes?.includes("edge_gone") ? "edge_gone" : "abort";
    if (reason === "edge_gone") ttl = Math.round(baseCd * 2);
  } else if (
    state === "needs_attention" ||
    status === "failed" ||
    state.includes("failed")
  ) {
    burn.na_n += 1;
    // Infra / CEX API fails are not "edge was bad" — long CD starves Learning
    // sessions after a single buy/whitelist glitch (e.g. okx "All operations failed").
    const blob = `${trade.failure_reason ?? ""} ${trade.notes ?? ""}`.toLowerCase();
    const infra =
      /all operations failed|whitelist|verified address|58207|58350|insufficient balance|balance not enough|131001|131002|100202|http 400|http 401|http 403|rate limit|timeout/.test(
        blob,
      );
    const learning = parseAutopilotPolicy(settings.get("autopilot_policy")) === "learning";
    if (infra && learning) {
      // First infra fails: short CD. Storm of same route → long CD so Armed
      // sessions do not spam identical OKX buy fails for hours.
      const { rows: recent } = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM executed_trades
         WHERE mode = 'live' AND status = 'failed'
           AND buy_exchange = $1 AND sell_exchange = $2 AND symbol = $3
           AND started_at > now() - interval '2 hours'
           AND (
             failure_reason ILIKE '%All operations failed%'
             OR failure_reason ILIKE '%58207%'
             OR failure_reason ILIKE '%whitelist%'
             OR failure_reason ILIKE '%verified address%'
           )`,
        [trade.buy_exchange, trade.sell_exchange, trade.symbol],
      );
      const stormN = Number(recent[0]?.n ?? 0);
      if (stormN >= 3) {
        ttl = Math.max(baseCd * 4, 3_600_000); // ≥1h
        reason = "infra_storm";
      } else {
        ttl = Math.min(baseCd, 300_000); // 5 min
        reason = "infra_fail";
      }
    } else {
      ttl = Math.round(baseCd * 2.5);
      reason = "needs_attention";
    }
  }

  await writeBurn(redis, burn);
  // Champion re-entry: even wins get a short route cooldown (offline 15m).
  if (championOn && reentryCd > 0 && ttl < reentryCd) {
    ttl = reentryCd;
    if (reason === "ok" || reason === "win") reason = "reentry";
  }
  if (ttl > 0) {
    await setRouteCooldown(redis, key, ttl, reason);
  }

  // Risky local Halt: 1 burn → off 30m (does not flip global mode).
  const book = params.book ?? null;
  if (
    championOn &&
    book === "risky" &&
    (reason === "loss" ||
      reason === "abort" ||
      reason === "edge_gone" ||
      reason === "needs_attention")
  ) {
    const { setRiskyLocalHalt } = await import("./autopilotChampion.js");
    const haltMs = numSetting(
      settings,
      "autopilot_risky_local_halt_ms",
      1_800_000,
    );
    await setRiskyLocalHalt(redis, haltMs);
  }

  await audit(db, trade.user_id, "autopilot_outcome", {
    trade_id: trade.id,
    route: key,
    status,
    guided_state: state,
    pnl,
    cooldown_ms: ttl,
    reason,
    burn,
    book,
  });

  // T0 P0: fail/burn/abort · T1 P1: successful complete
  if (
    reason === "loss" ||
    reason === "abort" ||
    reason === "edge_gone" ||
    reason === "needs_attention" ||
    reason === "infra_fail" ||
    reason === "infra_storm"
  ) {
    void import("./telegramOps.js")
      .then(({ notifyRoundFailP0 }) =>
        notifyRoundFailP0({ redis, trade, outcome: reason }),
      )
      .catch(() => {
        /* telegram optional */
      });
  } else if (reason === "win" || reason === "ok" || reason === "reentry") {
    if (status === "completed") {
      void import("./telegramOps.js")
        .then(({ notifyRoundOkP1 }) => notifyRoundOkP1({ redis, trade }))
        .catch(() => {
          /* telegram optional */
        });
    }
  }

  await maybeTriggerBurnHalt(db, redis, settings, trade.user_id);
}

export async function maybeTriggerBurnHalt(
  db: pg.Pool,
  redis: Redis,
  settings: Map<string, unknown>,
  userId: string | null,
): Promise<boolean> {
  const mode = parseAutopilotMode(settings.get("autopilot_mode"));
  if (mode === "off" || mode === "halt") return mode === "halt";

  // Learning often hits CEX whitelist / eligibility while collecting addresses —
  // don't Halt after 2 NA or the session dies before the matrix fills in.
  const policy = parseAutopilotPolicy(settings.get("autopilot_policy"));
  const learning = policy === "learning";
  const burnHalt = numSetting(
    settings,
    "autopilot_burn_halt_usdt",
    learning ? 8 : 5,
  );
  const abortRateMax = numSetting(settings, "autopilot_abort_rate_halt", 0.6);
  const abortMinN = numSetting(
    settings,
    "autopilot_abort_halt_min_n",
    learning ? 8 : 3,
  );
  const naHalt = numSetting(
    settings,
    "autopilot_na_halt_count",
    learning ? 8 : 2,
  );

  const burn = await readBurn(redis);
  const abortRate =
    burn.started_n > 0 ? burn.abort_n / burn.started_n : 0;

  let reason: string | null = null;
  if (burn.burn_usdt >= burnHalt) {
    reason = `burn ${burn.burn_usdt.toFixed(2)} USDT ≥ ${burnHalt}`;
  } else if (burn.na_n >= naHalt) {
    reason = `needs_attention ×${burn.na_n} ≥ ${naHalt}`;
  } else if (burn.started_n >= abortMinN && abortRate >= abortRateMax) {
    reason = `abort_rate ${(abortRate * 100).toFixed(0)}% (n=${burn.started_n})`;
  }

  if (!reason) return false;
  await enterHalt(
    db,
    redis,
    {
      reason,
      at: Date.now(),
      burn_usdt: burn.burn_usdt,
      abort_rate: abortRate,
      na_count: burn.na_n,
    },
    userId,
  );
  return true;
}

async function loadBookBid(
  redis: Redis,
  exchange: string,
  symbol: string,
): Promise<number | null> {
  const raw = await redis.get(RedisKeys.book(exchange, symbol));
  if (!raw) return null;
  try {
    const book = JSON.parse(raw) as {
      bid?: number;
      bids?: Array<{ price: number } | [number, number]>;
    };
    if (book.bid && book.bid > 0) return book.bid;
    const b0 = book.bids?.[0];
    if (!b0) return null;
    const p = Array.isArray(b0) ? Number(b0[0]) : Number(b0.price);
    return p > 0 ? p : null;
  } catch {
    return null;
  }
}

function withdrawFeeFromLegs(legs: unknown): number {
  if (!legs || typeof legs !== "object") return 0;
  const o = legs as {
    fee_quote?: { withdraw_fee_usdt?: number };
    withdraw_fee_usdt?: number;
  };
  const q = Number(o.fee_quote?.withdraw_fee_usdt);
  if (Number.isFinite(q) && q > 0) return q;
  const flat = Number(o.withdraw_fee_usdt);
  return Number.isFinite(flat) && flat > 0 ? flat : 0;
}

/**
 * Post-buy pre-withdraw: if sell-side bid edge collapsed → unwind.
 * Only for autopilot-sourced in-flight processes.
 *
 * Edge includes expected withdraw fee so Learning does not false-abort while
 * all-in (board − wd) is still alive. Learning default min edge is −0.15%
 * (strict stays 0) to avoid instant kill on micro noise.
 */
export async function maybeAutoAbortEdgeGone(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  settings: Map<string, unknown>;
  processes: CadProcess[];
}): Promise<void> {
  const policy = parseAutopilotPolicy(params.settings.get("autopilot_policy"));
  const learning = policy === "learning";
  const minEdge = numSetting(
    params.settings,
    "autopilot_abort_min_edge_pct",
    learning ? -0.15 : 0,
  );
  const maxLoss = numSetting(params.settings, "autopilot_max_loss_usdt", 2);
  for (const proc of params.processes) {
    if (proc.source !== "autopilot" || proc.kind !== "guided_round") continue;
    if (!proc.trade_id) continue;

    const { rows } = await params.db.query<{
      id: string;
      status: string;
      guided_state: string | null;
      buy_fill_qty: string | null;
      buy_fill_price: string | null;
      buy_fee_usdt: string | null;
      asset_withdraw_id: string | null;
      symbol: string;
      buy_exchange: string;
      sell_exchange: string;
      notional_usdt: string;
      notes: string | null;
      user_id: string;
      legs_json: unknown;
    }>(
      `SELECT id, status, guided_state, buy_fill_qty, buy_fill_price, buy_fee_usdt,
              asset_withdraw_id, symbol, buy_exchange, sell_exchange, notional_usdt,
              notes, user_id, legs_json
       FROM executed_trades WHERE id = $1`,
      [proc.trade_id],
    );
    const row = rows[0];
    if (!row || row.status !== "in_progress") continue;
    if (row.asset_withdraw_id) continue;
    const qty = Number(row.buy_fill_qty) || 0;
    const buyPx = Number(row.buy_fill_price) || 0;
    if (!(qty > 0 && buyPx > 0)) continue;

    const state = row.guided_state ?? "";
    const preWd =
      state === "awaiting_withdraw_confirm" ||
      state === "buy_filled" ||
      state === "fee_blocked";
    if (!preWd && state !== "buying") continue;
    if (!preWd) continue;

    const bid = await loadBookBid(
      params.redis,
      row.sell_exchange,
      row.symbol,
    );
    if (bid == null) continue;

    const wdFee = withdrawFeeFromLegs(row.legs_json);
    const buyCost = buyPx * qty + (Number(row.buy_fee_usdt) || 0);
    const proceeds = bid * qty;
    // Net vs buy after expected withdraw fee (matches Learning all-in better).
    const netAfterWd = proceeds - buyCost - wdFee;
    const edgePct = (netAfterWd / buyCost) * 100;
    const estLoss = Math.max(0, -netAfterWd);

    const edgeGone = edgePct < minEdge;
    const burnTooMuch = estLoss > maxLoss + 1e-9;
    if (!edgeGone && !burnTooMuch) continue;

    const why = edgeGone
      ? `edge_gone ${edgePct.toFixed(3)}% < ${minEdge}% (wd_fee=${wdFee.toFixed(3)})`
      : `est_loss ${estLoss.toFixed(2)} > ${maxLoss}`;

    opsLog({
      scope: "autopilot",
      message: "auto-abort pre-wd",
      tradeId: row.id,
      symbol: row.symbol,
      meta: { why, edgePct, estLoss, bid, buyPx, wdFee, minEdge },
    });

    await params.db.query(
      `UPDATE executed_trades SET notes = $2 WHERE id = $1`,
      [row.id, `ap5 auto-abort: ${why}`],
    );

    const { abortLiveUnwind } = await import("./rounds.js");
    const result = await abortLiveUnwind(
      params.db,
      params.redis,
      params.masterKey,
      row.id,
      { unwindConfirmed: true },
    );
    await audit(params.db, row.user_id, "autopilot_auto_abort", {
      trade_id: row.id,
      why,
      ok: result.ok,
      error: result.ok ? undefined : result.error,
    });
  }
}
