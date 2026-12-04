import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import {
  DEFAULT_FEE_TABLE,
  DEFAULT_ROUTE_MAX_FEE_USDT,
  EQUALIZE_EXCHANGES,
  EXCHANGE_IDS,
  RedisChannels,
  RedisKeys,
  attachGuidedPnl,
  buildEqualizePlan,
  computeGuidedPnl,
  normalizeLiveReadiness,
  normalizeNetwork,
  pickTransferRoute,
  quoteSpreadAtNotional,
  suggestRoundAmountUsdt,
  tokenBaseFromSymbol,
  type BalancesAggregate,
  type BookLevel,
  type DepthQuote,
  type EqualizeExchangeId,
  type EqualizePlan,
  type ExecutedTrade,
  type ExchangeId,
  type FeeTable,
  type GuidedPnlContext,
  type GuidedRoundMode,
  type GuidedRoundState,
  type OrderBook,
  type GuidedTradeLegs,
  type RebalancePlan,
  type RoundCoverage,
  type RoundPreview,
  type SpreadRow,
  type TradeStatus,
  type TransferRoute,
  type WalletAssetStatus,
} from "@cad/shared";
import { requireAuth } from "./auth.js";
import { maskAddress, upsertVerifiedAddress } from "./addressBook.js";
import {
  ensureWithdrawAllowlist,
  upsertWithdrawAllowlist,
} from "./withdrawAllowlist.js";
import { audit } from "./db.js";
import { upsertRoundTripFromGuided } from "./guidedAnalytics.js";
import { opsError, opsLog } from "./opsLog.js";
import {
  makeClientOrderId,
  spotGetOrder,
  spotMarketBuy,
  spotMarketSell,
  SpotApiError,
  SpotUnsupportedError,
} from "./spot/index.js";
import {
  computePnlSummary,
  forceBalancePoll,
  forceWalletPoll,
  loadActiveTrade,
  publishTrade,
  rowToTrade,
  type TradeRow,
} from "./trades.js";
import {
  makeRebalanceClientId,
  walletEnsureBingxSpotUsdt,
  walletEnsureBingxSpotAsset,
  walletEnsureBlofinSpotUsdt,
  walletEnsureBlofinSpotAsset,
  walletGetDepositAddress,
  walletGetWithdrawStatus,
  walletWithdrawUsdt,
  WalletApiError,
} from "./wallet/index.js";
import { recoverTradeStuckInventory } from "./inventoryRecover.js";

const DAILY_TZ = "Asia/Ho_Chi_Minh";

/** In-flight live buy tasks (dedupe per trade). */
const liveBuyInflight = new Set<string>();
const liveUnwindInflight = new Set<string>();
const liveRebalanceInflight = new Set<string>();
const liveWithdrawInflight = new Set<string>();
const liveSellInflight = new Set<string>();
const liveEqualizeInflight = new Set<string>();
const rebalancePollTimers = new Map<string, ReturnType<typeof setTimeout>>();
const depositPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
const equalizePollTimers = new Map<string, ReturnType<typeof setTimeout>>();

const DEFAULT_WHITELIST = ["arbitrum", "base", "trc20"];

type SettingsMap = Record<string, unknown>;

type PaperTimer = ReturnType<typeof setTimeout>;

const paperTimers = new Map<string, PaperTimer>();

function numSetting(cfg: SettingsMap, key: string, fallback: number): number {
  const v = cfg[key];
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function boolSetting(cfg: SettingsMap, key: string, fallback: boolean): boolean {
  const v = cfg[key];
  if (typeof v === "boolean") return v;
  return fallback;
}

function whitelistSetting(cfg: SettingsMap): string[] {
  const v = cfg.rebalance_network_whitelist;
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === "string" && x.length > 0);
  }
  return [...DEFAULT_WHITELIST];
}

async function loadSettings(db: pg.Pool): Promise<SettingsMap> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  const out: SettingsMap = {};
  for (const r of rows) out[r.key] = r.value_json;
  return out;
}

async function dailyGuidedNotionalUsed(db: pg.Pool): Promise<number> {
  const { rows } = await db.query<{ used: string }>(
    `SELECT COALESCE(SUM(notional_usdt), 0)::text AS used
     FROM executed_trades
     WHERE kind = 'guided'
       AND started_at >= (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)`,
    [DAILY_TZ],
  );
  return Number(rows[0]?.used ?? 0);
}

/** Block new live writes when kill-switch or write flags flipped off. */
async function assertLiveWritesAllowed(
  db: pg.Pool,
  step: "buy" | "rebalance" | "withdraw" | "sell" | "equalize",
): Promise<void> {
  const settings = await loadSettings(db);
  if (boolSetting(settings, "guided_kill_switch", false)) {
    throw new Error("Kill-switch: live-записи остановлены админом");
  }
  if (!boolSetting(settings, "guided_round_enabled", false)) {
    throw new Error("Guided Round выключен");
  }
  if (boolSetting(settings, "guided_round_paper", true)) {
    throw new Error("Включён paper — live write запрещён");
  }
  if (
    (step === "buy" || step === "sell") &&
    !boolSetting(settings, "guided_round_spot_execute", false)
  ) {
    throw new Error("Spot execute выключен");
  }
  if (
    step === "rebalance" &&
    !boolSetting(settings, "guided_round_rebalance_execute", false)
  ) {
    throw new Error("Rebalance execute выключен");
  }
  if (
    step === "withdraw" &&
    !boolSetting(settings, "guided_round_withdraw_execute", false)
  ) {
    throw new Error("Withdraw execute выключен");
  }
  if (step === "equalize") {
    if (!boolSetting(settings, "guided_round_equalize_execute", false)) {
      throw new Error("Equalize execute выключен");
    }
    if (boolSetting(settings, "equalize_shadow_only", true)) {
      throw new Error("Equalize shadow_only — withdraw запрещён");
    }
  }
}

async function readAggregate(redis: Redis): Promise<BalancesAggregate | null> {
  const raw = await redis.get(RedisKeys.balancesAggregate);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BalancesAggregate;
  } catch {
    return null;
  }
}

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

async function loadBook(
  redis: Redis,
  exchange: ExchangeId,
  symbol: string,
): Promise<OrderBook | null> {
  const raw = await redis.get(RedisKeys.book(exchange, symbol));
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

async function loadSpread(
  redis: Redis,
  spreadId: string,
): Promise<SpreadRow | null> {
  const raw = await redis.get(RedisKeys.spread(spreadId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SpreadRow;
  } catch {
    return null;
  }
}

async function loadWalletAsset(
  redis: Redis,
  exchange: ExchangeId,
  asset: string,
): Promise<WalletAssetStatus | null> {
  const raw = await redis.get(RedisKeys.wallet(exchange, asset));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as WalletAssetStatus;
  } catch {
    return null;
  }
}

async function resolveTransferRoute(params: {
  redis: Redis;
  spread: SpreadRow;
  amountUsdt: number;
  maxFeeUsdt: number;
}): Promise<TransferRoute> {
  const { redis, spread, amountUsdt, maxFeeUsdt } = params;
  const asset = tokenBaseFromSymbol(spread.symbol);
  const [buyWallet, sellWallet] = await Promise.all([
    loadWalletAsset(redis, spread.buy_exchange, asset),
    loadWalletAsset(redis, spread.sell_exchange, asset),
  ]);
  return pickTransferRoute({
    asset,
    buyExchange: spread.buy_exchange,
    sellExchange: spread.sell_exchange,
    buyWallet,
    sellWallet,
    priceUsdt: spread.buy_vwap,
    notionalUsdt: amountUsdt,
    maxFeeUsdt,
  });
}

function matchWalletNetwork(
  wallet: WalletAssetStatus,
  network: string,
): WalletAssetStatus["networks"][number] | null {
  const want = normalizeNetwork(network).network;
  const rawWant = network.toLowerCase();
  return (
    wallet.networks.find((n) => n.network === want) ??
    wallet.networks.find((n) => n.network_raw.toLowerCase() === rawWant) ??
    wallet.networks.find(
      (n) => normalizeNetwork(n.network_raw).network === want,
    ) ??
    null
  );
}

/**
 * Fresh wallet poll + fee vs route_max_fee_usdt (Gate tier spikes).
 * Call before confirm-withdraw claim.
 */
async function refreshAndCheckWithdrawFee(params: {
  redis: Redis;
  trade: ExecutedTrade;
  maxFeeUsdt: number;
  by?: string;
}): Promise<
  | {
      ok: true;
      feeCoin: number | null;
      feeUsdt: number | null;
      checkedAt: number;
      feeSource?: "live" | "preview_fallback";
    }
  | {
      ok: false;
      error: string;
      message: string;
      feeCoin: number | null;
      feeUsdt: number | null;
      checkedAt: number;
    }
> {
  const { redis, trade, maxFeeUsdt } = params;
  const asset = tokenBaseFromSymbol(trade.symbol);
  const network =
    trade.withdraw_network ??
    trade.network ??
    trade.legs?.asset_withdraw?.network ??
    null;
  const price =
    trade.buy_fill_price ??
    (trade.buy_fill_qty && trade.notional_usdt
      ? trade.notional_usdt / trade.buy_fill_qty
      : null);

  const prev = await loadWalletAsset(redis, trade.buy_exchange, asset);
  const prevTs = prev?.ts ?? 0;
  await forceWalletPoll(
    redis,
    trade.buy_exchange,
    asset,
    prevTs,
    params.by ?? trade.user_id,
  );
  const wallet = await loadWalletAsset(redis, trade.buy_exchange, asset);
  const checkedAt = Date.now();

  if (!network) {
    return {
      ok: false,
      error: "fee_check_no_network",
      message: "Нет сети вывода для проверки комиссии",
      feeCoin: null,
      feeUsdt: null,
      checkedAt,
    };
  }
  if (!wallet || wallet.mode === "mock" || wallet.stale) {
    return {
      ok: false,
      error: "fee_check_stale",
      message:
        "Не удалось обновить fee сети с биржи — подтвердите позже или abort",
      feeCoin: null,
      feeUsdt: null,
      checkedAt,
    };
  }

  const net = matchWalletNetwork(wallet, network);
  if (!net) {
    return {
      ok: false,
      error: "fee_check_no_network",
      message: `Сеть ${network} не найдена в свежем статусе кошелька`,
      feeCoin: null,
      feeUsdt: null,
      checkedAt,
    };
  }
  if (!net.withdraw_enabled) {
    return {
      ok: false,
      error: "withdraw_closed",
      message: "Вывод на сети закрыт (свежий статус биржи)",
      feeCoin: net.withdraw_fee,
      feeUsdt:
        net.withdraw_fee != null && price != null && price > 0
          ? net.withdraw_fee * price
          : null,
      checkedAt,
    };
  }

  const feeCoin = net.withdraw_fee;
  let feeUsdt =
    feeCoin != null && price != null && price > 0 ? feeCoin * price : null;
  let feeSource: "live" | "preview_fallback" = "live";

  const PREVIEW_FEE_TTL_MS = 20 * 60 * 1000;
  if (feeUsdt == null) {
    const quote = trade.legs?.fee_quote;
    const quoted = quote?.withdraw_fee_usdt;
    const quotedAt = quote?.quoted_at;
    const ageOk =
      quotedAt != null &&
      Number.isFinite(quotedAt) &&
      checkedAt - quotedAt <= PREVIEW_FEE_TTL_MS;
    if (
      quoted != null &&
      Number.isFinite(quoted) &&
      quoted >= 0 &&
      ageOk &&
      quoted <= maxFeeUsdt + 1e-9
    ) {
      feeUsdt = quoted;
      feeSource = "preview_fallback";
    } else {
      return {
        ok: false,
        error: "fee_unknown",
        message:
          "Биржа не отдала актуальную комиссию вывода — вывод заблокирован",
        feeCoin,
        feeUsdt,
        checkedAt,
      };
    }
  }

  if (feeUsdt > maxFeeUsdt + 1e-9) {
    const quoted = trade.legs?.fee_quote?.withdraw_fee_usdt;
    const spikeHint =
      quoted != null && feeUsdt > quoted + 0.05
        ? ` (было ~${quoted.toFixed(2)} USDT в preview)`
        : "";
    return {
      ok: false,
      error: "fee_spike",
      message: `Комиссия сети ${feeUsdt.toFixed(2)} USDT выше лимита ${maxFeeUsdt} USDT${spikeHint}. Не подтверждайте — abort или дождитесь снижения fee на бирже.`,
      feeCoin,
      feeUsdt,
      checkedAt,
    };
  }

  return { ok: true, feeCoin, feeUsdt, checkedAt, feeSource };
}

async function persistWithdrawFeeSnapshot(
  db: pg.Pool,
  redis: Redis,
  trade: ExecutedTrade,
  snap: {
    feeCoin: number | null;
    feeUsdt: number | null;
    checkedAt: number;
  },
): Promise<ExecutedTrade | null> {
  const legs: GuidedTradeLegs = {
    ...(trade.legs ?? {}),
    asset_withdraw: trade.legs?.asset_withdraw
      ? {
          ...trade.legs.asset_withdraw,
          fee_coin: snap.feeCoin,
          fee_usdt: snap.feeUsdt,
          fee_checked_at: snap.checkedAt,
        }
      : trade.legs?.asset_withdraw,
  };
  const draft: ExecutedTrade = { ...trade, legs };
  const { legs: legsPnl } = withGuidedPnl(draft);
  return updateGuidedTrade(db, redis, trade.id, { legs_json: legsPnl });
}

async function estimateUsdtTransferFee(
  redis: Redis,
  from: ExchangeId,
  network: string,
): Promise<number | null> {
  const raw = await redis.get(RedisKeys.wallet(from, "USDT"));
  if (!raw) return null;
  try {
    const wallet = JSON.parse(raw) as {
      networks?: Array<{
        network?: string;
        withdraw_fee?: number | null;
        withdraw_enabled?: boolean;
      }>;
    };
    const hit = wallet.networks?.find(
      (n) => n.network === network && n.withdraw_enabled !== false,
    );
    if (hit?.withdraw_fee != null && Number.isFinite(hit.withdraw_fee)) {
      return Number(hit.withdraw_fee);
    }
  } catch {
    /* ignore */
  }
  return null;
}

function freeUsdtByExchange(
  agg: BalancesAggregate | null,
): Record<EqualizeExchangeId, number> {
  const out: Record<EqualizeExchangeId, number> = {
    bybit: 0,
    gate: 0,
    bingx: 0,
    okx: 0,
    kucoin: 0,
    bitunix: 0,
    coinw: 0,
    phemex: 0,
    xt: 0,
    blofin: 0,
  };
  for (const ex of EQUALIZE_EXCHANGES) {
    out[ex] = Math.max(0, Number(agg?.exchanges[ex]?.free_usdt) || 0);
  }
  return out;
}

/**
 * Stage 3: plan equalize after sell. Shadow / paper never sends withdraw.
 * Live execute is stage 4 (`guided_round_equalize_execute`).
 */
async function planAndAttachEqualize(params: {
  db: pg.Pool;
  redis: Redis;
  trade: ExecutedTrade;
  agg: BalancesAggregate | null;
  /** Force shadow statuses even if execute flag on (paper). */
  forceShadow?: boolean;
}): Promise<{ plan: EqualizePlan; legs: GuidedTradeLegs }> {
  const { db, redis, trade, agg } = params;
  const settings = await loadSettings(db);
  const execute = boolSetting(settings, "guided_round_equalize_execute", false);
  const shadowOnly = boolSetting(settings, "equalize_shadow_only", true);
  const shadow = params.forceShadow === true || !execute || shadowOnly;
  const network = pickRebalanceNetwork(
    (() => {
      const raw = settings.network_whitelist;
      if (Array.isArray(raw)) {
        return raw.map(String).filter(Boolean);
      }
      return DEFAULT_WHITELIST;
    })(),
    trade.withdraw_network ?? trade.network,
  );
  const free = freeUsdtByExchange(agg);
  const feeByExchange: Partial<Record<EqualizeExchangeId, number | null>> = {};
  await Promise.all(
    EQUALIZE_EXCHANGES.map(async (ex) => {
      feeByExchange[ex] = await estimateUsdtTransferFee(redis, ex, network);
    }),
  );
  const plan = buildEqualizePlan({
    free,
    minDeltaUsdt: numSetting(settings, "equalize_min_delta_usdt", 10),
    minLegUsdt: numSetting(settings, "equalize_min_leg_usdt", 5),
    maxFeeUsdt: numSetting(settings, "equalize_max_fee_usdt", 3),
    maxFeePctOfLeg: numSetting(settings, "equalize_max_fee_pct_of_leg", 1),
    feeBufferUsdt: numSetting(settings, "inventory_fee_buffer_usdt", 2),
    feeByExchange,
    network,
    shadow,
  });
  const legs: GuidedTradeLegs = {
    ...(trade.legs ?? {}),
    equalize: plan,
  };
  opsLog({
    scope: "rounds",
    message: plan.skipped_reason
      ? `equalize skipped: ${plan.skipped_reason}`
      : `equalize plan ${plan.legs.length} leg(s)`,
    tradeId: trade.id,
    phase: shadow ? "equalize_shadow" : "equalize_plan",
    meta: {
      skipped: plan.skipped_reason ?? null,
      est_fee_usdt: plan.est_fee_usdt,
      total_free_usdt: plan.total_free_usdt,
      legs: plan.legs.length,
    },
  });
  return { plan, legs };
}

function markEqualizeCredited(plan: EqualizePlan): EqualizePlan {
  if (!plan.legs.length) return plan;
  return {
    ...plan,
    legs: plan.legs.map((l) =>
      l.status === "failed" ? l : { ...l, status: "credited" as const },
    ),
  };
}

function clearEqualizePoll(tradeId: string): void {
  const t = equalizePollTimers.get(tradeId);
  if (t) clearTimeout(t);
  equalizePollTimers.delete(tradeId);
}

function shouldExecuteEqualize(settings: SettingsMap, plan: EqualizePlan): boolean {
  if (!plan.legs.length || plan.skipped_reason) return false;
  if (!boolSetting(settings, "guided_round_equalize_execute", false)) {
    return false;
  }
  if (boolSetting(settings, "equalize_shadow_only", true)) return false;
  return true;
}

/** Attach canonical PnL snapshot into legs. */
function withGuidedPnl(
  trade: ExecutedTrade,
  ctx?: GuidedPnlContext,
): { legs: GuidedTradeLegs; realized: number | null; warning: string | null } {
  const snap = computeGuidedPnl(trade, ctx);
  const warning =
    snap.basis === "mixed" && snap.note
      ? snap.note
      : snap.note && snap.basis === "equity"
        ? snap.note
        : null;
  return {
    legs: attachGuidedPnl(trade, snap),
    realized: snap.net_usdt,
    warning,
  };
}

async function finishLiveRoundAfterSell(params: {
  db: pg.Pool;
  redis: Redis;
  trade: ExecutedTrade;
  agg: BalancesAggregate | null;
  sellFallbackPnl: number;
}): Promise<void> {
  const { db, redis, trade, agg, sellFallbackPnl } = params;
  const after = agg?.total_equity_usdt ?? null;
  const fresh = await loadTradeById(db, trade.id);
  const base = fresh ?? trade;
  const draft: ExecutedTrade = {
    ...base,
    status: "completed",
    guided_state: "completed",
    balance_after_usdt: after,
  };
  const { legs, realized, warning } = withGuidedPnl(draft);
  const finalRealized =
    realized != null && Number.isFinite(realized)
      ? realized
      : Number.isFinite(sellFallbackPnl)
        ? sellFallbackPnl
        : null;
  await updateGuidedTrade(db, redis, trade.id, {
    guided_state: "completed",
    status: "completed",
    step_label: "Готово",
    balance_after_usdt: after,
    realized_pnl_usdt: finalRealized,
    legs_json:
      finalRealized === realized
        ? legs
        : attachGuidedPnl(draft, {
            ...computeGuidedPnl(draft),
            net_usdt: finalRealized,
            running_usdt: finalRealized,
            basis: "equity",
            note: warning ?? "fallback sell proceeds",
          }),
    balance_warning: warning,
    notes: "live round complete",
    ended: true,
  });
}

async function runLiveEqualize(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): Promise<void> {
  if (liveEqualizeInflight.has(tradeId)) return;
  liveEqualizeInflight.add(tradeId);
  try {
    await assertLiveWritesAllowed(db, "equalize");
    const trade = await loadTradeById(db, tradeId);
    if (!trade || trade.status !== "in_progress" || trade.mode !== "live") {
      return;
    }
    const plan = trade.legs?.equalize;
    if (!plan?.legs?.length || plan.skipped_reason) {
      const agg = await readAggregate(redis);
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "reconciling",
        step_label: "Сверка",
      });
      await finishLiveRoundAfterSell({
        db,
        redis,
        trade,
        agg,
        sellFallbackPnl: trade.realized_pnl_usdt ?? 0,
      });
      return;
    }

    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "equalizing",
      step_label: "Equalize",
    });

    const baselines = freeUsdtByExchange(await readAggregate(redis));
    const nextLegs = [...plan.legs];

    for (let i = 0; i < nextLegs.length; i++) {
      const leg = nextLegs[i]!;
      if (leg.withdraw_id && leg.status !== "failed") continue;
      const deposit = await walletGetDepositAddress(
        db,
        masterKey,
        leg.to,
        "USDT",
        leg.network,
      );
      const hex = tradeId.replace(/-/g, "").slice(0, 18);
      const clientId = `eq${leg.from.slice(0, 1)}${leg.to.slice(0, 1)}${hex}`.slice(
        0,
        32,
      );
      try {
        const wd = await walletWithdrawUsdt(db, masterKey, leg.from, {
          asset: "USDT",
          network: leg.network,
          networkRaw: "",
          address: deposit.address,
          tag: deposit.tag,
          amount: leg.amount_usdt,
          clientRequestId: clientId,
        });
        nextLegs[i] = {
          ...leg,
          status: "sent",
          withdraw_id: wd.withdrawId,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        nextLegs[i] = { ...leg, status: "failed" };
        await updateGuidedTrade(db, redis, tradeId, {
          guided_state: "needs_attention",
          status: "failed",
          step_label: "Equalize: ошибка",
          failure_reason: `${leg.from}→${leg.to}: ${msg}`.slice(0, 500),
          legs_json: {
            ...(trade.legs ?? {}),
            equalize: { ...plan, legs: nextLegs, baselines, started_at: Date.now() },
          },
          notes: "equalize withdraw failed",
          ended: true,
        });
        return;
      }
    }

    const equalize: EqualizePlan = {
      ...plan,
      shadow: false,
      legs: nextLegs,
      baselines,
      started_at: Date.now(),
    };
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "awaiting_equalize_deposits",
      step_label: "Equalize deposit",
      legs_json: { ...(trade.legs ?? {}), equalize },
    });
    opsLog({
      scope: "rounds",
      message: `equalize sent ${nextLegs.length} leg(s)`,
      tradeId,
      phase: "equalize_sent",
    });
    scheduleEqualizeWait(db, redis, masterKey, tradeId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    opsError("rounds", "equalize failed", err, {
      tradeId,
      phase: "equalizing",
    });
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Equalize: ошибка",
      failure_reason: msg.slice(0, 500),
      notes: "equalize failed",
      ended: true,
    });
  } finally {
    liveEqualizeInflight.delete(tradeId);
  }
}

function scheduleEqualizeWait(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): void {
  clearEqualizePoll(tradeId);
  equalizePollTimers.set(
    tradeId,
    setTimeout(
      () => void pollEqualizeDeposits(db, redis, masterKey, tradeId),
      3_000,
    ),
  );
}

async function pollEqualizeDeposits(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): Promise<void> {
  const trade = await loadTradeById(db, tradeId);
  if (
    !trade ||
    trade.status !== "in_progress" ||
    trade.guided_state !== "awaiting_equalize_deposits"
  ) {
    return;
  }
  const plan = trade.legs?.equalize;
  if (!plan?.legs?.length) {
    const agg = await readAggregate(redis);
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "reconciling",
      step_label: "Сверка",
    });
    await finishLiveRoundAfterSell({
      db,
      redis,
      trade,
      agg,
      sellFallbackPnl: trade.realized_pnl_usdt ?? 0,
    });
    return;
  }

  const settings = await loadSettings(db);
  const timeoutMs = numSetting(
    settings,
    "equalize_deposit_timeout_ms",
    2_700_000,
  );
  const pollMs = numSetting(settings, "equalize_poll_ms", 8_000);
  const started = plan.started_at ?? trade.started_at;
  if (Date.now() - started > timeoutMs) {
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Equalize: timeout",
      failure_reason: `Equalize deposit > ${(timeoutMs / 60_000).toFixed(0)} мин`,
      notes: "equalize deposit timeout",
      ended: true,
    });
    return;
  }

  let legs = plan.legs;
  legs = await Promise.all(
    legs.map(async (leg) => {
      if (!leg.withdraw_id || leg.status === "credited" || leg.status === "failed") {
        return leg;
      }
      try {
        const st = await walletGetWithdrawStatus(
          db,
          masterKey,
          leg.from,
          leg.withdraw_id,
        );
        if (st.status === "failed") return { ...leg, status: "failed" as const };
        return { ...leg, status: leg.status === "planned" ? "sent" : leg.status };
      } catch {
        return leg;
      }
    }),
  );
  if (legs.some((l) => l.status === "failed")) {
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Equalize: withdraw failed",
      failure_reason: "Equalize withdraw отклонён",
      legs_json: { ...(trade.legs ?? {}), equalize: { ...plan, legs } },
      notes: "equalize withdraw failed",
      ended: true,
    });
    return;
  }

  const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
  const agg = await forceBalancePoll(redis, trade.user_id, prevTaken);
  const free = freeUsdtByExchange(agg);
  const baselines = plan.baselines ?? plan.free;
  const credited = legs.map((leg) => {
    if (leg.status === "credited") return leg;
    const base = Number(baselines[leg.to]) || 0;
    const fee = leg.fee_usdt ?? 1;
    const need = Math.max(0, leg.amount_usdt - fee - 0.5);
    if (free[leg.to] + 1e-9 >= base + need) {
      return { ...leg, status: "credited" as const };
    }
    return leg;
  });
  const allOk = credited.every((l) => l.status === "credited");
  await updateGuidedTrade(db, redis, tradeId, {
    legs_json: { ...(trade.legs ?? {}), equalize: { ...plan, legs: credited } },
    step_label: allOk
      ? "Сверка"
      : `Equalize · ${credited.filter((l) => l.status === "credited").length}/${credited.length}`,
  });

  if (allOk) {
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "reconciling",
      step_label: "Сверка",
    });
    const fresh = await forceBalancePoll(
      redis,
      trade.user_id,
      agg?.taken_at ?? 0,
    );
    await finishLiveRoundAfterSell({
      db,
      redis,
      trade,
      agg: fresh ?? agg,
      sellFallbackPnl: trade.realized_pnl_usdt ?? 0,
    });
    return;
  }

  equalizePollTimers.set(
    tradeId,
    setTimeout(
      () => void pollEqualizeDeposits(db, redis, masterKey, tradeId),
      pollMs,
    ),
  );
}

function pickRebalanceNetwork(
  whitelist: string[],
  preferred?: string | null,
): string {
  if (preferred && whitelist.includes(preferred)) return preferred;
  return whitelist[0] ?? "arbitrum";
}

function buildRebalancePlan(params: {
  need: number;
  mode: "equal_split" | "pick_sources";
  sources: ExchangeId[];
  freeByEx: Record<string, number>;
  network: string;
  feesByEx: Record<string, number | null>;
}): RebalancePlan | null {
  const { need, mode, sources, freeByEx, network, feesByEx } = params;
  if (!(need > 0) || !sources.length) return null;

  const eligible = sources.filter((ex) => (freeByEx[ex] ?? 0) > 1e-9);
  if (!eligible.length) return null;

  if (mode === "pick_sources" && eligible.length === 1) {
    const ex = eligible[0]!;
    const amt = Math.min(need, freeByEx[ex] ?? 0);
    if (amt <= 0) return null;
    return {
      asset: "USDT",
      need_usdt: need,
      mode,
      sources: [
        {
          exchange: ex,
          amount_usdt: amt,
          network,
          fee_usdt: feesByEx[ex] ?? null,
        },
      ],
    };
  }

  // equal_split across eligible (or picked) sources that have free
  const share = need / eligible.length;
  const planSources: RebalancePlan["sources"] = [];
  let remaining = need;
  for (let i = 0; i < eligible.length; i++) {
    const ex = eligible[i]!;
    const isLast = i === eligible.length - 1;
    const want = isLast ? remaining : Math.min(share, remaining);
    const amt = Math.min(want, freeByEx[ex] ?? 0);
    if (amt > 1e-9) {
      planSources.push({
        exchange: ex,
        amount_usdt: Number(amt.toFixed(6)),
        network,
        fee_usdt: feesByEx[ex] ?? null,
      });
      remaining -= amt;
    }
  }
  if (!planSources.length) return null;
  return {
    asset: "USDT",
    need_usdt: need,
    mode: "equal_split",
    sources: planSources,
  };
}

async function quoteAtAmount(
  redis: Redis,
  buy: ExchangeId,
  sell: ExchangeId,
  symbol: string,
  amount: number,
  withdrawFeeUsdt: number | null,
): Promise<DepthQuote | null> {
  const [buyBook, sellBook, fees] = await Promise.all([
    loadBook(redis, buy, symbol),
    loadBook(redis, sell, symbol),
    loadFees(redis),
  ]);
  if (!buyBook || !sellBook) return null;
  return quoteSpreadAtNotional({
    buyAsks: buyBook.asks,
    sellBids: sellBook.bids,
    notionalUsdt: amount,
    buyFee: fees.taker[buy],
    sellFee: fees.taker[sell],
    withdrawFeeUsdt: withdrawFeeUsdt,
    withdrawPct: withdrawFeeUsdt == null ? fees.withdraw_pct : 0,
  });
}

export async function buildRoundPreview(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  spreadId: string;
  amountUsdt: number;
  rebalanceMode?: "equal_split" | "pick_sources";
  rebalanceSources?: ExchangeId[];
  warnConfirmed?: boolean;
}): Promise<RoundPreview | { error: string; message: string; status: number }> {
  const {
    db,
    redis,
    masterKey,
    userId,
    spreadId,
    amountUsdt,
    rebalanceMode = "equal_split",
    rebalanceSources,
  } = params;

  const settings = await loadSettings(db);
  const enabled = boolSetting(settings, "guided_round_enabled", false);
  const paper = boolSetting(settings, "guided_round_paper", true);
  const spotExecute = boolSetting(settings, "guided_round_spot_execute", false);
  const killSwitch = boolSetting(settings, "guided_kill_switch", false);
  const mode: GuidedRoundMode = paper ? "paper" : "live";
  const maxNotional = numSetting(settings, "max_notional_usdt", 200);
  const warnNotional = numSetting(settings, "warn_notional_usdt", 100);
  const maxDaily = numSetting(settings, "max_daily_notional_usdt", 1000);
  const smokeMax = numSetting(settings, "smoke_max_notional_usdt", 50);
  const rebalanceMaxFee = numSetting(settings, "rebalance_max_fee_usdt", 3);
  const routeMaxFee = numSetting(
    settings,
    "route_max_fee_usdt",
    DEFAULT_ROUTE_MAX_FEE_USDT,
  );
  const onlyClear = boolSetting(settings, "only_clear_spreads", true);
  const whitelist = whitelistSetting(settings);
  const minNet = numSetting(settings, "min_net_pct", -0.2);
  const dailyUsed = await dailyGuidedNotionalUsed(db);
  const dailyRemaining = Math.max(0, maxDaily - dailyUsed);
  const liveGo = normalizeLiveReadiness(settings.live_readiness_json).go;

  const blockers: string[] = [];
  const warnings: string[] = [];

  if (!enabled) {
    return {
      error: "disabled",
      message: "Guided Round выключен в настройках",
      status: 403,
    };
  }
  if (killSwitch && !paper) {
    blockers.push("Kill-switch включён — live-круги заблокированы");
  }
  if (!paper && !spotExecute) {
    blockers.push(
      "Live spot выключен (включите guided_round_spot_execute или paper)",
    );
  }
  if (!(amountUsdt > 0)) {
    return {
      error: "invalid_amount",
      message: "Сумма должна быть больше 0",
      status: 400,
    };
  }

  const spread = await loadSpread(redis, spreadId);
  if (!spread) {
    return {
      error: "spread_not_found",
      message: "Связка не найдена или устарела",
      status: 404,
    };
  }

  const buy = spread.buy_exchange;
  const sell = spread.sell_exchange;
  // AP6: several guided rounds OK; block only duplicate route or over concurrent cap.
  const maxConc = Math.max(
    1,
    Math.min(12, numSetting(settings, "autopilot_max_concurrent", 2)),
  );
  const { rows: activeRows } = await db.query<{
    n: string;
    same_route: boolean;
  }>(
    `SELECT
       count(*)::text AS n,
       bool_or(symbol = $2 AND buy_exchange = $3 AND sell_exchange = $4) AS same_route
     FROM executed_trades
     WHERE user_id = $1 AND status = 'in_progress' AND kind = 'guided'`,
    [userId, spread.symbol, buy, sell],
  );
  const activeN = Number(activeRows[0]?.n ?? 0);
  if (activeRows[0]?.same_route) {
    blockers.push("Этот маршрут уже в работе");
  } else if (activeN >= maxConc) {
    blockers.push(`Уже ${activeN} круга(ов) · лимит ${maxConc}`);
  }

  // Without Go/No-Go: hard smoke cap on live amounts (paper unrestricted).
  if (!paper && !liveGo && amountUsdt > smokeMax + 1e-9) {
    blockers.push(
      `Без Go/No-Go live максимум ${smokeMax} USDT (smoke). Закройте чеклист в Admin → Готовность.`,
    );
  }
  // Soft rails — operator picks amount; max_notional advisory when Go is on.
  if (amountUsdt > maxNotional + 1e-9) {
    warnings.push(
      `Сумма выше мягкого потолка ${maxNotional} USDT (можно продолжить)`,
    );
  }
  if (amountUsdt > dailyRemaining + 1e-9) {
    warnings.push(
      `Дневной оборот ${dailyUsed.toFixed(0)}/${maxDaily} USDT — мягкий ориентир`,
    );
  }
  if (!paper && !liveGo) {
    warnings.push(
      `Режим микро-smoke: live ≤ ${smokeMax} USDT до Go/No-Go`,
    );
  }

  if (onlyClear) {
    const bad = spread.markers.some((m) =>
      [
        "BLOCK",
        "WITHDRAW_CLOSED",
        "DEPOSIT_CLOSED",
        "NO_ROUTE",
        "FEE_HIGH",
        "BELOW_MIN_WD",
        "INSUFFICIENT",
      ].includes(m),
    );
    if (bad) blockers.push("Связка не CLEAR — запуск заблокирован");
  }

  const route = await resolveTransferRoute({
    redis,
    spread,
    amountUsdt,
    maxFeeUsdt: routeMaxFee,
  });
  const network = route.ok ? route.network : null;
  const networkLabel = route.ok ? route.network_label : null;
  if (!route.ok) {
    if (route.reason === "fee_too_high") {
      blockers.push(
        `Комиссия сети выше лимита ${routeMaxFee} USDT (route_max_fee_usdt)`,
      );
    } else if (route.reason === "below_withdraw_min") {
      blockers.push(
        "Сумма круга ниже минимального вывода монеты на доступных сетях",
      );
    } else {
      blockers.push("Нет открытого маршрута сети buy→sell");
    }
  }

  const agg = await readAggregate(redis);
  if (!agg || agg.stale) {
    warnings.push("Балансы устарели или недоступны");
  }
  const buyFree = agg?.exchanges[buy]?.free_usdt ?? 0;
  const others = EXCHANGE_IDS.filter((ex) => ex !== buy).map((ex) => ({
    exchange: ex,
    free_usdt: agg?.exchanges[ex]?.free_usdt ?? 0,
  }));
  const othersTotal = others.reduce((s, x) => s + x.free_usdt, 0);

  let coverage: RoundCoverage = "ok";
  let rebalancePlan: RebalancePlan | null = null;
  const need = Math.max(0, amountUsdt - buyFree);

  if (need > 1e-6) {
    if (need > othersTotal + 1e-6) {
      coverage = "insufficient";
      blockers.push(
        `Не хватает ${(need - othersTotal).toFixed(2)} USDT на всех биржах`,
      );
    } else {
      coverage = "needs_rebalance";
      const freeByEx: Record<string, number> = {};
      for (const o of others) freeByEx[o.exchange] = o.free_usdt;
      const sourceList =
        rebalanceSources?.length && rebalanceMode === "pick_sources"
          ? rebalanceSources.filter((ex) => ex !== buy)
          : others.filter((o) => o.free_usdt > 0).map((o) => o.exchange);

      const net = pickRebalanceNetwork(whitelist, network);
      const feesByEx: Record<string, number | null> = {};
      await Promise.all(
        sourceList.map(async (ex) => {
          feesByEx[ex] = await estimateUsdtTransferFee(redis, ex, net);
        }),
      );

      rebalancePlan = buildRebalancePlan({
        need,
        mode: rebalanceMode,
        sources: sourceList,
        freeByEx,
        network: net,
        feesByEx,
      });
      if (!rebalancePlan) {
        blockers.push("Не удалось собрать план добора USDT");
      } else {
        const covered = rebalancePlan.sources.reduce(
          (s, x) => s + x.amount_usdt,
          0,
        );
        if (covered + 1e-6 < need) {
          blockers.push("Добор не покрывает недостающую сумму");
        }
        const rebalFee = rebalancePlan.sources.reduce(
          (s, x) => s + (x.fee_usdt ?? 0),
          0,
        );
        if (rebalFee > rebalanceMaxFee + 1e-9) {
          blockers.push(
            `Комиссия добора ${rebalFee.toFixed(2)} USDT выше лимита ${rebalanceMaxFee}`,
          );
        }
        if (!boolSetting(settings, "guided_round_rebalance_execute", false) && !paper) {
          blockers.push("Добор USDT в live выключен (нужен paper или флаг)");
        }
      }
    }
  }

  const withdrawFee =
    spread.withdraw_fee_usdt ?? route.fee_usdt ?? null;
  const depth = await quoteAtAmount(
    redis,
    buy,
    sell,
    spread.symbol,
    amountUsdt,
    withdrawFee,
  );

  let quote: RoundPreview["quote"] = null;
  const rebalanceFeeUsdt =
    rebalancePlan?.sources.reduce((s, x) => s + (x.fee_usdt ?? 0), 0) ?? 0;

  if (!depth) {
    blockers.push("Нет стакана для расчёта прибыли");
  } else {
    const expectedNetPct =
      depth.net_pct - (amountUsdt > 0 ? (rebalanceFeeUsdt / amountUsdt) * 100 : 0);
    const expectedNetUsdt = (expectedNetPct / 100) * amountUsdt;
    quote = {
      expected_net_usdt: expectedNetUsdt,
      expected_net_pct: expectedNetPct,
      thin: depth.thin,
      withdraw_fee_usdt: withdrawFee,
      rebalance_fee_usdt: rebalanceFeeUsdt,
    };
    if (depth.thin) {
      warnings.push("Стакан тонкий на этой сумме");
    }
    if (expectedNetPct < minNet) {
      const msg = `Ожидаемый net ${expectedNetPct.toFixed(2)}% ниже порога ${minNet}%`;
      // Paper: allow walkthrough; live: hard block
      if (mode === "paper") warnings.push(msg);
      else blockers.push(msg);
    }
  }

  // Live: sync CAD allowlist from sell-exchange live deposit (not arbitrary addrs).
  // CEX address-whitelist on buy remains operator/CEX — API withdraw will fail if missing.
  if (!paper && route.ok && network) {
    const asset = tokenBaseFromSymbol(spread.symbol);
    try {
      const dep = await walletGetDepositAddress(
        db,
        masterKey,
        sell,
        asset,
        network,
      );
      const net = dep.network || network;
      await upsertVerifiedAddress(db, dep, `preview ${asset}`);
      const { created } = await ensureWithdrawAllowlist(db, {
        source: buy,
        dest: sell,
        asset,
        network: net,
        destAddress: dep.address,
        note: "auto from live deposit preview",
      });
      if (created) {
        warnings.push(
          `CAD allowlist: ${buy}→${sell} ${asset}/${net} добавлен из live deposit ${sell}. На ${buy} адрес должен быть в CEX whitelist (иначе withdraw отклонит API).`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      blockers.push(
        `Не удалось получить deposit-адрес ${sell}: ${msg.slice(0, 120)}`,
      );
    }
  }

  // R9 (2026-10-16): no second click for ≥ warn_notional — soft warning only.
  if (amountUsdt >= warnNotional - 1e-9) {
    warnings.push(
      `Сумма ≥ ${warnNotional} USDT (мягкий ориентир · отдельное подтверждение не требуется)`,
    );
  }
  const requiresWarnConfirm = false;

  const rebalExecute =
    paper || boolSetting(settings, "guided_round_rebalance_execute", false);
  // Live without rebal: only buy free. Paper / rebal ON: full inventory.
  const balanceCap = rebalExecute
    ? buyFree + othersTotal
    : buyFree;
  const railCap = !paper && !liveGo
    ? Math.min(smokeMax, maxNotional, dailyRemaining)
    : Math.min(maxNotional, dailyRemaining);

  let suggested_amount_usdt = 0;
  let suggested_capped_by: RoundPreview["suggested_capped_by"] = "none";
  let book_fillable_usdt = 0;
  const [buyBookSug, sellBookSug, feesSug] = await Promise.all([
    loadBook(redis, buy, spread.symbol),
    loadBook(redis, sell, spread.symbol),
    loadFees(redis),
  ]);
  if (buyBookSug && sellBookSug) {
    const sug = suggestRoundAmountUsdt({
      buyAsks: buyBookSug.asks,
      sellBids: sellBookSug.bids,
      buyFee: feesSug.taker[buy],
      sellFee: feesSug.taker[sell],
      withdrawFeeUsdt: withdrawFee,
      withdrawPct: withdrawFee == null ? feesSug.withdraw_pct : 0,
      minNetPct: minNet,
      balanceCapUsdt: Math.max(0, balanceCap - 0.5),
      railCapUsdt: railCap,
    });
    suggested_amount_usdt = sug.amount_usdt;
    suggested_capped_by = sug.capped_by;
    book_fillable_usdt = sug.book_fillable_usdt;
  }

  return {
    ok: blockers.length === 0,
    buy_exchange: buy,
    sell_exchange: sell,
    symbol: spread.symbol,
    network,
    network_label: networkLabel,
    amount_usdt: amountUsdt,
    balances: {
      buy_free_usdt: buyFree,
      others,
      others_total_usdt: othersTotal,
    },
    coverage,
    rebalance_plan: rebalancePlan,
    quote,
    blockers,
    warnings,
    mode,
    requires_warn_confirm: requiresWarnConfirm,
    warn_notional_usdt: warnNotional,
    max_notional_usdt: maxNotional,
    max_daily_notional_usdt: maxDaily,
    daily_used_usdt: dailyUsed,
    daily_remaining_usdt: dailyRemaining,
    kill_switch: killSwitch,
    live_go: liveGo,
    smoke_max_notional_usdt: smokeMax,
    suggested_amount_usdt,
    suggested_capped_by,
    book_fillable_usdt,
  };
}

function clearPaperTimer(tradeId: string): void {
  const t = paperTimers.get(tradeId);
  if (t) clearTimeout(t);
  paperTimers.delete(tradeId);
}

async function updateGuidedTrade(
  db: pg.Pool,
  redis: Redis,
  tradeId: string,
  patch: {
    guided_state?: GuidedRoundState;
    step_index?: number;
    step_label?: string;
    status?: TradeStatus;
    realized_pnl_usdt?: number | null;
    balance_after_usdt?: number | null;
    balance_warning?: string | null;
    notes?: string | null;
    failure_reason?: string | null;
    client_buy_order_id?: string | null;
    buy_order_id?: string | null;
    buy_fill_qty?: number | null;
    buy_fill_price?: number | null;
    buy_fee_usdt?: number | null;
    client_sell_order_id?: string | null;
    sell_order_id?: string | null;
    sell_fill_qty?: number | null;
    sell_fill_price?: number | null;
    sell_fee_usdt?: number | null;
    mid_at_confirm?: number | null;
    legs_json?: GuidedTradeLegs | null;
    unwind_confirm_required?: boolean;
    withdraw_address?: string | null;
    withdraw_network?: string | null;
    asset_withdraw_id?: string | null;
    ended?: boolean;
  },
): Promise<ExecutedTrade | null> {
  const sets: string[] = [];
  const vals: unknown[] = [];
  let i = 1;
  if (patch.guided_state !== undefined) {
    sets.push(`guided_state = $${i++}`);
    vals.push(patch.guided_state);
  }
  if (patch.step_index !== undefined) {
    sets.push(`step_index = $${i++}`);
    vals.push(patch.step_index);
  }
  if (patch.step_label !== undefined) {
    sets.push(`step_label = $${i++}`);
    vals.push(patch.step_label);
  }
  if (patch.status !== undefined) {
    sets.push(`status = $${i++}`);
    vals.push(patch.status);
  }
  if (patch.realized_pnl_usdt !== undefined) {
    sets.push(`realized_pnl_usdt = $${i++}`);
    vals.push(patch.realized_pnl_usdt);
  }
  if (patch.balance_after_usdt !== undefined) {
    sets.push(`balance_after_usdt = $${i++}`);
    vals.push(patch.balance_after_usdt);
  }
  if (patch.balance_warning !== undefined) {
    sets.push(`balance_warning = $${i++}`);
    vals.push(patch.balance_warning);
  }
  if (patch.notes !== undefined) {
    sets.push(`notes = $${i++}`);
    vals.push(patch.notes);
  }
  if (patch.failure_reason !== undefined) {
    sets.push(`failure_reason = $${i++}`);
    vals.push(patch.failure_reason);
  }
  if (patch.client_buy_order_id !== undefined) {
    sets.push(`client_buy_order_id = $${i++}`);
    vals.push(patch.client_buy_order_id);
  }
  if (patch.buy_order_id !== undefined) {
    sets.push(`buy_order_id = $${i++}`);
    vals.push(patch.buy_order_id);
  }
  if (patch.buy_fill_qty !== undefined) {
    sets.push(`buy_fill_qty = $${i++}`);
    vals.push(patch.buy_fill_qty);
  }
  if (patch.buy_fill_price !== undefined) {
    sets.push(`buy_fill_price = $${i++}`);
    vals.push(patch.buy_fill_price);
  }
  if (patch.buy_fee_usdt !== undefined) {
    sets.push(`buy_fee_usdt = $${i++}`);
    vals.push(patch.buy_fee_usdt);
  }
  if (patch.client_sell_order_id !== undefined) {
    sets.push(`client_sell_order_id = $${i++}`);
    vals.push(patch.client_sell_order_id);
  }
  if (patch.sell_order_id !== undefined) {
    sets.push(`sell_order_id = $${i++}`);
    vals.push(patch.sell_order_id);
  }
  if (patch.sell_fill_qty !== undefined) {
    sets.push(`sell_fill_qty = $${i++}`);
    vals.push(patch.sell_fill_qty);
  }
  if (patch.sell_fill_price !== undefined) {
    sets.push(`sell_fill_price = $${i++}`);
    vals.push(patch.sell_fill_price);
  }
  if (patch.sell_fee_usdt !== undefined) {
    sets.push(`sell_fee_usdt = $${i++}`);
    vals.push(patch.sell_fee_usdt);
  }
  if (patch.mid_at_confirm !== undefined) {
    sets.push(`mid_at_confirm = $${i++}`);
    vals.push(patch.mid_at_confirm);
  }
  if (patch.legs_json !== undefined) {
    sets.push(`legs_json = $${i++}::jsonb`);
    vals.push(
      patch.legs_json != null ? JSON.stringify(patch.legs_json) : null,
    );
  }
  if (patch.unwind_confirm_required !== undefined) {
    sets.push(`unwind_confirm_required = $${i++}`);
    vals.push(patch.unwind_confirm_required);
  }
  if (patch.withdraw_address !== undefined) {
    sets.push(`withdraw_address = $${i++}`);
    vals.push(patch.withdraw_address);
  }
  if (patch.withdraw_network !== undefined) {
    sets.push(`withdraw_network = $${i++}`);
    vals.push(patch.withdraw_network);
  }
  if (patch.asset_withdraw_id !== undefined) {
    sets.push(`asset_withdraw_id = $${i++}`);
    vals.push(patch.asset_withdraw_id);
  }
  if (patch.ended) {
    sets.push(`ended_at = now()`);
  }
  if (!sets.length) return null;
  vals.push(tradeId);
  const { rows } = await db.query<TradeRow>(
    `UPDATE executed_trades SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`,
    vals,
  );
  const trade = rows[0] ? rowToTrade(rows[0]) : null;
  if (trade) {
    try {
      const { syncProcessFromTrade } = await import("./autopilotProcesses.js");
      await syncProcessFromTrade(redis, trade, { db });
    } catch {
      /* non-fatal */
    }
    if (trade.status === "in_progress") {
      await publishTrade(redis, trade, trade.user_id);
    } else {
      await redis.del(RedisKeys.tradeLock(trade.spread_id));
      // Push final trade so the wizard can show summary before active is cleared.
      await redis.publish(
        RedisChannels.trades,
        JSON.stringify({
          type: "trade",
          data: trade,
          user_id: trade.user_id,
        }),
      );
      await publishTrade(redis, null, trade.user_id);
      await redis.publish(
        RedisChannels.trades,
        JSON.stringify({
          type: "trade_ended",
          data: trade,
          user_id: trade.user_id,
        }),
      );
      try {
        await upsertRoundTripFromGuided(db, trade);
      } catch (err) {
        opsError("rounds", "round_trip upsert failed", err, {
          tradeId: trade.id,
          symbol: trade.symbol,
          phase: trade.guided_state ?? undefined,
        });
      }
      try {
        await audit(db, trade.user_id, "guided_round_ended", {
          trade_id: trade.id,
          status: trade.status,
          guided_state: trade.guided_state,
          mode: trade.mode,
          notional_usdt: trade.notional_usdt,
          realized_pnl_usdt: trade.realized_pnl_usdt,
          symbol: trade.symbol,
        });
        opsLog({
          scope: "rounds",
          message: "guided round ended",
          tradeId: trade.id,
          symbol: trade.symbol,
          phase: trade.guided_state ?? undefined,
          meta: {
            status: trade.status,
            mode: trade.mode,
            pnl: trade.realized_pnl_usdt,
            failure: trade.failure_reason,
          },
        });
      } catch {
        /* ignore */
      }
    }
  }
  return trade;
}

type StepDef = {
  state: GuidedRoundState;
  index: number;
  label: string;
  /** Wait for operator confirm before leaving this state */
  awaitConfirm?: boolean;
};

function paperSteps(hasRebalance: boolean): StepDef[] {
  const steps: StepDef[] = [];
  let i = 1;
  if (hasRebalance) {
    steps.push({
      state: "rebalancing",
      index: i++,
      label: "Добор USDT",
    });
    steps.push({
      state: "awaiting_rebalance_deposit",
      index: i++,
      label: "Ожидание USDT на buy",
    });
  }
  steps.push({ state: "buying", index: i++, label: "Покупка" });
  steps.push({ state: "buy_filled", index: i++, label: "Покупка исполнена" });
  // R8: no human confirm — paper advances through this state on timer.
  steps.push({
    state: "awaiting_withdraw_confirm",
    index: i++,
    label: "Вывод",
  });
  steps.push({ state: "withdrawing", index: i++, label: "Вывод" });
  steps.push({
    state: "awaiting_deposit",
    index: i++,
    label: "Ожидание депозита",
  });
  steps.push({ state: "selling", index: i++, label: "Продажа" });
  steps.push({ state: "sell_filled", index: i++, label: "Продажа исполнена" });
  steps.push({ state: "equalizing", index: i++, label: "Equalize" });
  steps.push({
    state: "awaiting_equalize_deposits",
    index: i++,
    label: "Equalize deposit",
  });
  steps.push({ state: "reconciling", index: i++, label: "Сверка" });
  return steps;
}

async function advancePaper(
  db: pg.Pool,
  redis: Redis,
  tradeId: string,
  delayMs: number,
): Promise<void> {
  clearPaperTimer(tradeId);
  const { rows } = await db.query<TradeRow>(
    `SELECT * FROM executed_trades WHERE id = $1`,
    [tradeId],
  );
  const row = rows[0];
  if (!row || row.status !== "in_progress" || row.kind !== "guided") return;
  const trade = rowToTrade(row);
  if (trade.mode !== "paper") return;

  const steps = paperSteps(!!trade.rebalance_plan?.sources?.length);
  const curIdx = steps.findIndex((s) => s.state === trade.guided_state);
  if (curIdx < 0) {
    // start first step
    const first = steps[0]!;
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: first.state,
      step_index: first.index,
      step_label: first.label,
    });
    if (first.awaitConfirm) return;
    paperTimers.set(
      tradeId,
      setTimeout(() => void advancePaper(db, redis, tradeId, delayMs), delayMs),
    );
    return;
  }

  const cur = steps[curIdx]!;
  if (cur.awaitConfirm) return;

  const next = steps[curIdx + 1];
  if (!next) {
    const draft: ExecutedTrade = {
      ...trade,
      status: "completed",
      guided_state: "completed",
      mode: "paper",
    };
    const { legs } = withGuidedPnl(draft);
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "completed",
      step_index: cur.index,
      step_label: "Готово",
      status: "completed",
      // Stage 4: paper has no economic realized — estimate lives in legs.pnl
      realized_pnl_usdt: null,
      legs_json: legs,
      notes: "paper complete · estimate only",
      ended: true,
    });
    return;
  }

  const patch: Parameters<typeof updateGuidedTrade>[3] = {
    guided_state: next.state,
    step_index: next.index,
    step_label: next.label,
  };

  // Paper confirm UI previously required withdraw_address — set a sentinel.
  if (next.state === "awaiting_withdraw_confirm" && !trade.withdraw_address) {
    patch.withdraw_address = `paper:${trade.sell_exchange}`;
    patch.withdraw_network = trade.network ?? trade.withdraw_network ?? "paper";
  }

  if (next.state === "equalizing") {
    const agg = await readAggregate(redis);
    const { legs } = await planAndAttachEqualize({
      db,
      redis,
      trade,
      agg,
      forceShadow: true,
    });
    patch.legs_json = legs;
  } else if (next.state === "awaiting_equalize_deposits") {
    const eq = trade.legs?.equalize;
    if (eq?.legs?.length) {
      patch.legs_json = {
        ...(trade.legs ?? {}),
        equalize: markEqualizeCredited(eq),
      };
    }
  }

  await updateGuidedTrade(db, redis, tradeId, patch);
  if (next.awaitConfirm) return;
  paperTimers.set(
    tradeId,
    setTimeout(() => void advancePaper(db, redis, tradeId, delayMs), delayMs),
  );
}

export async function resumePaperRounds(
  db: pg.Pool,
  redis: Redis,
): Promise<void> {
  const settings = await loadSettings(db);
  const delay = numSetting(settings, "paper_step_delay_ms", 2500);
  const { rows } = await db.query<TradeRow>(
    `SELECT * FROM executed_trades
     WHERE status = 'in_progress' AND kind = 'guided' AND mode = 'paper'`,
  );
  for (const row of rows) {
    const trade = rowToTrade(row);
    // R8: paper no longer waits on confirm — resume all in-progress paper rounds.
    paperTimers.set(
      trade.id,
      setTimeout(
        () => void advancePaper(db, redis, trade.id, delay),
        500,
      ),
    );
  }
  if (rows.length) {
    console.log(`[rounds] resumed ${rows.length} paper round(s)`);
  }
}

function midFromBook(book: OrderBook | null): number | null {
  if (!book?.bids?.[0] || !book?.asks?.[0]) return null;
  const bid = Number(book.bids[0].price);
  const ask = Number(book.asks[0].price);
  if (!(bid > 0) || !(ask > 0)) return null;
  return (bid + ask) / 2;
}

async function runLiveBuy(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): Promise<void> {
  if (liveBuyInflight.has(tradeId)) return;
  liveBuyInflight.add(tradeId);
  try {
    await assertLiveWritesAllowed(db, "buy");
    const { rows } = await db.query<TradeRow>(
      `SELECT * FROM executed_trades WHERE id = $1`,
      [tradeId],
    );
    const row = rows[0];
    if (!row || row.status !== "in_progress" || row.kind !== "guided") return;
    const trade = rowToTrade(row);
    if (trade.mode !== "live") return;
    if (
      trade.guided_state !== "buying" &&
      trade.guided_state !== "preflight_ok"
    ) {
      return;
    }

    const settings = await loadSettings(db);
    const maxSlip = numSetting(settings, "max_slippage_pct", 0.3);

    const clientBuyId =
      trade.client_buy_order_id ?? makeClientOrderId(trade.id, "b");
    if (!trade.client_buy_order_id) {
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "buying",
        step_index: 1,
        step_label: "Покупка",
        client_buy_order_id: clientBuyId,
      });
    } else {
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "buying",
        step_index: 1,
        step_label: "Покупка",
      });
    }

    // Resume: already filled?
    const existing = await spotGetOrder(
      db,
      masterKey,
      trade.buy_exchange,
      trade.symbol,
      clientBuyId,
    );
    if (existing && existing.filledQty > 0 && existing.status === "Filled") {
      await finalizeLiveBuy(db, redis, masterKey, trade, existing);
      return;
    }

    const midConfirm = trade.mid_at_confirm;
    const book = await loadBook(redis, trade.buy_exchange, trade.symbol);
    const midNow = midFromBook(book);
    if (
      midConfirm != null &&
      midNow != null &&
      midConfirm > 0 &&
      Math.abs((midNow - midConfirm) / midConfirm) * 100 > maxSlip
    ) {
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "failed",
        status: "failed",
        step_label: "Slippage",
        failure_reason: `Slippage ${(Math.abs((midNow - midConfirm) / midConfirm) * 100).toFixed(2)}% > ${maxSlip}%`,
        notes: "slippage guard before buy",
        ended: true,
      });
      return;
    }

    if (trade.buy_exchange === "bingx") {
      try {
        const fund = await walletEnsureBingxSpotUsdt(
          db,
          masterKey,
          trade.notional_usdt,
        );
        if (fund.transferred > 0) {
          opsLog({
            scope: "rounds",
            message: "bingx fund→spot before buy",
            tradeId,
            exchange: "bingx",
            symbol: trade.symbol,
            phase: "buying",
            meta: {
              transferred: fund.transferred,
              spotFree: fund.spotFree,
              need: trade.notional_usdt,
            },
          });
        }
      } catch (fundErr) {
        const fundMsg =
          fundErr instanceof Error ? fundErr.message : String(fundErr);
        await updateGuidedTrade(db, redis, tradeId, {
          guided_state: "failed",
          status: "failed",
          step_label: "BingX Fund→Spot",
          failure_reason: fundMsg.slice(0, 500),
          notes: "bingx fund transfer before buy failed",
          client_buy_order_id: clientBuyId,
          ended: true,
        });
        return;
      }
    }

    if (trade.buy_exchange === "blofin") {
      try {
        const fund = await walletEnsureBlofinSpotUsdt(
          db,
          masterKey,
          trade.notional_usdt,
        );
        if (fund.transferred > 0) {
          opsLog({
            scope: "rounds",
            message: "blofin funding→spot before buy",
            tradeId,
            exchange: "blofin",
            symbol: trade.symbol,
            phase: "buying",
            meta: {
              transferred: fund.transferred,
              spotFree: fund.spotFree,
              need: trade.notional_usdt,
            },
          });
        }
      } catch (fundErr) {
        const fundMsg =
          fundErr instanceof Error ? fundErr.message : String(fundErr);
        await updateGuidedTrade(db, redis, tradeId, {
          guided_state: "failed",
          status: "failed",
          step_label: "BloFin Funding→Spot",
          failure_reason: fundMsg.slice(0, 500),
          notes: "blofin funding transfer before buy failed",
          client_buy_order_id: clientBuyId,
          ended: true,
        });
        return;
      }
    }

    // Cap quote to cash USDT on buy venue. free_usdt equity can include dust
    // alts → market buy quote_ccy exceeds spendable USDT → OKX "All operations failed".
    let quoteUsdt = trade.notional_usdt;
    {
      const prevTakenBuy = (await readAggregate(redis))?.taken_at ?? 0;
      const aggBuy = await forceBalancePoll(
        redis,
        trade.user_id,
        prevTakenBuy,
      );
      const cashUsdt = freeAssetQty(aggBuy, trade.buy_exchange, "USDT");
      // Leave dust + haircut for locks / rounding (same spirit as unwind 0.998).
      const maxQuote = Math.max(0, cashUsdt * 0.995 - 0.05);
      if (maxQuote >= 5 && quoteUsdt > maxQuote + 1e-9) {
        opsLog({
          scope: "rounds",
          message: "live buy quote capped to cash USDT",
          tradeId,
          exchange: trade.buy_exchange,
          symbol: trade.symbol,
          phase: "buying",
          meta: {
            requested: trade.notional_usdt,
            cashUsdt,
            maxQuote,
          },
        });
        quoteUsdt = Number(maxQuote.toFixed(2));
      }
    }

    opsLog({
      scope: "rounds",
      message: "live buy placing",
      tradeId,
      exchange: trade.buy_exchange,
      symbol: trade.symbol,
      phase: "buying",
      meta: { quoteUsdt, clientOrderId: clientBuyId },
    });
    const order = await spotMarketBuy(db, masterKey, trade.buy_exchange, {
      symbol: trade.symbol,
      quoteUsdt,
      clientOrderId: clientBuyId,
    });

    if (!(order.filledQty > 0)) {
      opsLog({
        level: "error",
        scope: "rounds",
        message: "live buy not filled",
        tradeId,
        exchange: trade.buy_exchange,
        symbol: trade.symbol,
        phase: "buying",
        meta: { status: order.rawStatus, orderId: order.orderId },
      });
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "failed",
        status: "failed",
        step_label: "Покупка не исполнена",
        failure_reason: `buy status ${order.rawStatus}`,
        buy_order_id: order.orderId || null,
        client_buy_order_id: clientBuyId,
        ended: true,
      });
      return;
    }

    const refreshed = await loadTradeById(db, tradeId);
    if (!refreshed) return;
    await finalizeLiveBuy(db, redis, masterKey, refreshed, order);
  } catch (err) {
    const msg =
      err instanceof SpotUnsupportedError || err instanceof SpotApiError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    opsError("rounds", "live buy failed", err, {
      tradeId,
      phase: "buying",
    });

    // Orphan fill: order may have filled after timeout / query miss.
    const clientBuyId =
      (await loadTradeById(db, tradeId))?.client_buy_order_id ??
      makeClientOrderId(tradeId, "b");
    const tradeSnap = await loadTradeById(db, tradeId);
    if (tradeSnap?.buy_exchange) {
      try {
        const orphan = await spotGetOrder(
          db,
          masterKey,
          tradeSnap.buy_exchange,
          tradeSnap.symbol,
          clientBuyId,
        );
        if (orphan && orphan.filledQty > 0) {
          opsLog({
            scope: "rounds",
            message: "live buy orphan fill recovered",
            tradeId,
            exchange: tradeSnap.buy_exchange,
            symbol: tradeSnap.symbol,
            phase: "buying",
            meta: { filledQty: orphan.filledQty, clientOrderId: clientBuyId },
          });
          await finalizeLiveBuy(db, redis, masterKey, tradeSnap, orphan);
          return;
        }
      } catch {
        /* fall through to failed / needs_attention */
      }
    }

    const isTimeout = /order timeout/i.test(msg);
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: isTimeout ? "needs_attention" : "failed",
      status: "failed",
      step_label: isTimeout
        ? "Покупка: timeout — проверьте fill"
        : "Ошибка покупки",
      failure_reason: msg.slice(0, 500),
      notes: isTimeout
        ? "buy timeout — verify fill; Abort may unwind if fill landed"
        : "live buy failed",
      client_buy_order_id: clientBuyId,
      ended: true,
    });
  } finally {
    liveBuyInflight.delete(tradeId);
  }
}

async function loadTradeById(
  db: pg.Pool,
  tradeId: string,
): Promise<ExecutedTrade | null> {
  const { rows } = await db.query<TradeRow>(
    `SELECT * FROM executed_trades WHERE id = $1`,
    [tradeId],
  );
  return rows[0] ? rowToTrade(rows[0]) : null;
}

async function finalizeLiveBuy(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  trade: ExecutedTrade,
  order: {
    orderId: string;
    clientOrderId: string;
    filledQty: number;
    avgPrice: number;
    feeUsdt: number;
  },
): Promise<void> {
  const asset = trade.symbol.split("/")[0]?.toUpperCase() ?? "";
  const network = trade.network ?? "arbitrum";
  let legs: GuidedTradeLegs = {
    ...(trade.legs ?? {}),
    buy: {
      client_order_id: order.clientOrderId,
      order_id: order.orderId,
      qty: order.filledQty,
      price: order.avgPrice,
      fee_usdt: order.feeUsdt,
      exchange: trade.buy_exchange,
    },
  };

  let withdrawAddress: string | null = null;
  let withdrawNetwork: string | null = network;
  let stepLabel = "Куплено";
  let notes = "buy filled";
  let feeOk = true;
  let feeBlockMsg: string | null = null;

  try {
    const dep = await walletGetDepositAddress(
      db,
      masterKey,
      trade.sell_exchange,
      asset,
      network,
    );
    await upsertVerifiedAddress(db, dep, `guided ${asset}`);
    withdrawAddress = dep.address;
    withdrawNetwork = dep.network;
    legs = {
      ...legs,
      deposit_target: {
        exchange: trade.sell_exchange,
        address: dep.address,
        network: dep.network,
        tag: dep.tag,
      },
      asset_withdraw: {
        exchange: trade.buy_exchange,
        asset,
        amount: order.filledQty,
        network: dep.network,
        address: dep.address,
        address_masked: maskAddress(dep.address),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stepLabel = "Куплено · нет адреса вывода";
    notes = `deposit address failed: ${msg.slice(0, 200)}`;
  }

  const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
  const agg = await forceBalancePoll(redis, trade.user_id, prevTaken);
  const settings = await loadSettings(db);
  const wdExecute = boolSetting(
    settings,
    "guided_round_withdraw_execute",
    false,
  );

  // Fee re-check before auto-withdraw (R8). Spike → pause, not silent send.
  try {
    const routeMaxFee = numSetting(
      settings,
      "route_max_fee_usdt",
      DEFAULT_ROUTE_MAX_FEE_USDT,
    );
    const draft: ExecutedTrade = {
      ...trade,
      buy_fill_qty: order.filledQty,
      buy_fill_price: order.avgPrice,
      withdraw_network: withdrawNetwork,
      network: withdrawNetwork ?? trade.network,
      legs,
    };
    const feeSnap = await refreshAndCheckWithdrawFee({
      redis,
      trade: draft,
      maxFeeUsdt: routeMaxFee,
      by: trade.user_id,
    });
    if (legs.asset_withdraw) {
      legs = {
        ...legs,
        asset_withdraw: {
          ...legs.asset_withdraw,
          fee_coin: feeSnap.feeCoin,
          fee_usdt: feeSnap.feeUsdt,
          fee_checked_at: feeSnap.checkedAt,
        },
      };
    }
    if (!feeSnap.ok) {
      feeOk = false;
      feeBlockMsg = feeSnap.message;
      stepLabel = "Куплено · fee сети";
      notes = `fee_check: ${feeSnap.message}`.slice(0, 400);
    }
  } catch (err) {
    feeOk = false;
    feeBlockMsg = err instanceof Error ? err.message : String(err);
    stepLabel = "Куплено · fee неизвестна";
    notes = `fee_check failed: ${feeBlockMsg}`.slice(0, 400);
  }

  // R8: auto-withdraw when safe; pause only on anomaly / wd OFF.
  const canAuto =
    feeOk && Boolean(withdrawAddress) && wdExecute;
  if (!wdExecute) {
    stepLabel = "Куплено · вывод выключен";
    notes = "withdraw_execute OFF — abort/unwind или включите флаг";
  } else if (!withdrawAddress) {
    stepLabel = "Куплено · нет адреса вывода";
  } else if (canAuto) {
    stepLabel = "Вывод";
    notes = "auto withdraw after buy (R8)";
  }

  const afterBuyDraft: ExecutedTrade = {
    ...trade,
    guided_state: "awaiting_withdraw_confirm",
    buy_fill_qty: order.filledQty,
    buy_fill_price: order.avgPrice,
    buy_fee_usdt: order.feeUsdt,
    legs,
    withdraw_address: withdrawAddress,
    withdraw_network: withdrawNetwork,
    balance_after_usdt: agg?.total_equity_usdt ?? null,
  };
  const { legs: legsWithPnl } = withGuidedPnl(afterBuyDraft);

  await updateGuidedTrade(db, redis, trade.id, {
    guided_state: "awaiting_withdraw_confirm",
    step_index: 2,
    step_label: stepLabel,
    client_buy_order_id: order.clientOrderId,
    buy_order_id: order.orderId,
    buy_fill_qty: order.filledQty,
    buy_fill_price: order.avgPrice,
    buy_fee_usdt: order.feeUsdt,
    legs_json: legsWithPnl,
    withdraw_address: withdrawAddress,
    withdraw_network: withdrawNetwork,
    balance_after_usdt: agg?.total_equity_usdt ?? null,
    notes,
  });

  if (canAuto) {
    opsLog({
      scope: "rounds",
      message: "auto-withdraw after buy",
      tradeId: trade.id,
      symbol: trade.symbol,
      phase: "awaiting_withdraw_confirm",
      meta: { qty: order.filledQty, network: withdrawNetwork },
    });
    void runLiveAssetWithdraw(db, redis, masterKey, trade.id).catch((err) => {
      opsError("rounds", "auto-withdraw failed", err, {
        tradeId: trade.id,
        phase: "withdrawing",
      });
    });
  } else if (feeBlockMsg) {
    opsLog({
      scope: "rounds",
      message: "auto-withdraw paused",
      tradeId: trade.id,
      symbol: trade.symbol,
      phase: "awaiting_withdraw_confirm",
      meta: { reason: feeBlockMsg.slice(0, 200), wdExecute },
    });
  }
}

/** Live unwind / abort path — also used by AP5 auto-abort. */
export async function abortLiveUnwind(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
  opts: { unwindConfirmed: boolean },
): Promise<
  | { ok: true; trade: ExecutedTrade }
  | { ok: false; error: string; message: string; trade?: ExecutedTrade }
> {
  return runLiveUnwind(db, redis, masterKey, tradeId, opts);
}

async function runLiveUnwind(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
  opts: { unwindConfirmed: boolean },
): Promise<
  | { ok: true; trade: ExecutedTrade }
  | { ok: false; error: string; message: string; trade?: ExecutedTrade }
> {
  if (liveUnwindInflight.has(tradeId)) {
    return {
      ok: false,
      error: "busy",
      message: "Разворот уже выполняется",
    };
  }
  liveUnwindInflight.add(tradeId);
  try {
    const trade = await loadTradeById(db, tradeId);
    const alreadySold =
      (trade?.legs?.sell?.qty ?? 0) > 0 || (trade?.legs?.unwind?.qty ?? 0) > 0;
    const recoverableFailed =
      trade != null &&
      trade.status === "failed" &&
      trade.guided_state === "needs_attention" &&
      (trade.buy_fill_qty ?? 0) > 0 &&
      !alreadySold &&
      !trade.asset_withdraw_id;
    if (!trade || (trade.status !== "in_progress" && !recoverableFailed)) {
      return {
        ok: false,
        error: "not_active",
        message: "Круг не активен",
        trade: trade ?? undefined,
      };
    }

    const qty = trade.buy_fill_qty ?? 0;
    if (!(qty > 0)) {
      const updated = await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "aborted",
        status: "abandoned",
        step_label: "Остановлено",
        realized_pnl_usdt: 0,
        notes: "aborted before fill",
        ended: true,
      });
      return { ok: true, trade: updated! };
    }

    const settings = await loadSettings(db);
    const maxUnwind = numSetting(settings, "max_unwind_loss_usdt", 2);
    const buyCost =
      (trade.buy_fill_price ?? 0) * qty + (trade.buy_fee_usdt ?? 0);
    const book = await loadBook(redis, trade.buy_exchange, trade.symbol);
    const bid = book?.bids?.[0] ? Number(book.bids[0].price) : null;
    const estProceeds = bid != null ? bid * qty : buyCost;
    const estLoss = Math.max(0, buyCost - estProceeds);
    if (estLoss > maxUnwind + 1e-9 && !opts.unwindConfirmed) {
      const updated = await updateGuidedTrade(db, redis, tradeId, {
        unwind_confirm_required: true,
        step_label: "Подтвердите разворот",
        notes: `unwind loss ~${estLoss.toFixed(2)} USDT`,
      });
      return {
        ok: false,
        error: "unwind_confirm_required",
        message: `Оценка потери разворота ≈ ${estLoss.toFixed(2)} USDT (лимит ${maxUnwind}). Подтвердите разворот.`,
        trade: updated ?? trade,
      };
    }

    // Fee often taken in base → free < buy_fill_qty. Cap to free before sell.
    const baseAsset = trade.symbol.split("/")[0] ?? "";
    const prevTakenForQty = (await readAggregate(redis))?.taken_at ?? 0;
    const aggForQty = await forceBalancePoll(
      redis,
      trade.user_id,
      prevTakenForQty,
    );
    const freeBase = freeAssetQty(aggForQty, trade.buy_exchange, baseAsset);
    let sellQty = qty;
    if (freeBase > 0) {
      // Cap to free; haircut avoids OKX "All operations failed" when sz ≈ free
      // (locks / fee-in-base / lot rounding) — stranded alts after whitelist fail.
      sellQty = Math.min(sellQty, freeBase * 0.998);
    } else if ((trade.buy_fee_usdt ?? 0) > 0) {
      // Fallback when balances lag: fee-in-base ≈ buy_fee field on some venues
      sellQty = Math.max(0, qty - (trade.buy_fee_usdt ?? 0));
    }
    if (!(sellQty > 0)) {
      const updated = await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "needs_attention",
        status: "failed",
        step_label: "Требует внимания",
        failure_reason: `unwind: нет свободного ${baseAsset}`,
        notes: "unwind failed — zero free base",
        ended: true,
      });
      // Inventory may already be on sell venue (wd raced) — recover both sides.
      const failed = updated ?? (await loadTradeById(db, tradeId));
      if (failed) {
        void recoverTradeStuckInventory({
          db,
          redis,
          masterKey,
          trade: failed,
        }).catch((err) =>
          opsError("rounds", "unwind-zero recover failed", err, { tradeId }),
        );
      }
      return {
        ok: false,
        error: "unwind_failed",
        message: `Нет свободного ${baseAsset} для разворота`,
        trade: updated ?? trade,
      };
    }

    await updateGuidedTrade(db, redis, tradeId, {
      status: "in_progress",
      guided_state: "selling",
      step_label: "Разворачиваем остаток…",
      unwind_confirm_required: false,
      failure_reason: null,
      notes: recoverableFailed
        ? "retry unwind after fee-in-base miss"
        : trade.notes,
    });

    // New client id on retry so venues don't treat rejected link-id as stuck.
    const clientSellId = recoverableFailed
      ? makeClientOrderId(trade.id, "u").replace(/^gu/, "ur").slice(0, 36)
      : makeClientOrderId(trade.id, "u");
    const order = await spotMarketSell(db, masterKey, trade.buy_exchange, {
      symbol: trade.symbol,
      baseQty: sellQty,
      clientOrderId: clientSellId,
    });

    const legs: GuidedTradeLegs = {
      ...(trade.legs ?? {}),
      unwind: {
        client_order_id: order.clientOrderId,
        order_id: order.orderId,
        qty: order.filledQty,
        price: order.avgPrice,
        fee_usdt: order.feeUsdt,
        exchange: trade.buy_exchange,
      },
    };

    const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
    const agg = await forceBalancePoll(redis, trade.user_id, prevTaken);
    const after = agg?.total_equity_usdt ?? null;
    const unwindDraft: ExecutedTrade = {
      ...trade,
      status: "abandoned",
      guided_state: "aborted_unwound",
      legs,
      balance_after_usdt: after,
    };
    const { legs: legsPnl, realized, warning } = withGuidedPnl(unwindDraft);

    const updated = await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "aborted_unwound",
      status: "abandoned",
      step_label: "Остановлено · развернуто",
      client_sell_order_id: clientSellId,
      sell_order_id: order.orderId,
      sell_fill_qty: order.filledQty,
      sell_fill_price: order.avgPrice,
      sell_fee_usdt: order.feeUsdt,
      legs_json: legsPnl,
      balance_after_usdt: after,
      realized_pnl_usdt: realized,
      balance_warning: warning,
      notes: "aborted + unwound on buy venue",
      ended: true,
    });
    return { ok: true, trade: updated! };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : String(err);
    opsError("rounds", "unwind failed", err, {
      tradeId,
      phase: "unwind",
    });
    const updated = await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Требует внимания",
      failure_reason: msg.slice(0, 500),
      notes: "unwind failed",
      ended: true,
    });
    const failed = updated ?? (await loadTradeById(db, tradeId));
    if (failed) {
      void recoverTradeStuckInventory({
        db,
        redis,
        masterKey,
        trade: failed,
      }).catch((recErr) =>
        opsError("rounds", "unwind-fail inventory recover failed", recErr, {
          tradeId,
        }),
      );
    }
    return {
      ok: false,
      error: "unwind_failed",
      message: msg,
      trade: updated ?? undefined,
    };
  } finally {
    liveUnwindInflight.delete(tradeId);
  }
}

function clearRebalancePoll(tradeId: string): void {
  const t = rebalancePollTimers.get(tradeId);
  if (t) clearTimeout(t);
  rebalancePollTimers.delete(tradeId);
}

async function runLiveRebalance(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): Promise<void> {
  if (liveRebalanceInflight.has(tradeId)) return;
  liveRebalanceInflight.add(tradeId);
  try {
    await assertLiveWritesAllowed(db, "rebalance");
    const trade = await loadTradeById(db, tradeId);
    if (!trade || trade.status !== "in_progress" || trade.mode !== "live") {
      return;
    }
    const plan = trade.rebalance_plan;
    if (!plan?.sources?.length) {
      void runLiveBuy(db, redis, masterKey, tradeId);
      return;
    }

    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "rebalancing",
      step_index: 1,
      step_label: "Добор USDT",
    });

    const network = plan.sources[0]!.network;
    const deposit = await walletGetDepositAddress(
      db,
      masterKey,
      trade.buy_exchange,
      "USDT",
      network,
    );

    const existingLegs = trade.legs?.rebalance ?? [];
    const legsOut: NonNullable<GuidedTradeLegs["rebalance"]> = [...existingLegs];

    for (const src of plan.sources) {
      const already = legsOut.find(
        (x) =>
          x.exchange === src.exchange &&
          x.withdraw_id &&
          x.status !== "failed",
      );
      if (already) continue;

      const clientId = makeRebalanceClientId(tradeId, src.exchange);
      try {
        // networkRaw left empty → donor adapter resolves its own chain code
        const wd = await walletWithdrawUsdt(db, masterKey, src.exchange, {
          asset: "USDT",
          network: src.network,
          networkRaw: "",
          address: deposit.address,
          tag: deposit.tag,
          amount: src.amount_usdt,
          clientRequestId: clientId,
        });
        legsOut.push({
          exchange: src.exchange,
          amount_usdt: src.amount_usdt,
          network: src.network,
          address: deposit.address,
          withdraw_id: wd.withdrawId,
          status: wd.status,
          tx_id: wd.txId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new WalletApiError(
          `${src.exchange}: ${msg}. Добавьте адрес ${deposit.address.slice(0, 10)}… (${network}) в whitelist вывода на ${src.exchange}.`,
        );
      }
    }

    const legs: GuidedTradeLegs = {
      ...(trade.legs ?? {}),
      rebalance: legsOut,
      deposit_target: {
        exchange: trade.buy_exchange,
        address: deposit.address,
        network: deposit.network,
        tag: deposit.tag,
      },
    };

    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "awaiting_rebalance_deposit",
      step_index: 2,
      step_label: "Ожидание USDT на buy",
      legs_json: legs,
      notes: `rebalance → ${deposit.address.slice(0, 10)}… ${network}`,
    });

    scheduleRebalanceWait(db, redis, masterKey, tradeId);
  } catch (err) {
    const msg =
      err instanceof WalletApiError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    opsError("rounds", "rebalance failed", err, {
      tradeId,
      phase: "rebalancing",
    });
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Добор: ошибка",
      failure_reason: msg.slice(0, 500),
      notes: "rebalance failed",
      ended: true,
    });
  } finally {
    liveRebalanceInflight.delete(tradeId);
  }
}

function scheduleRebalanceWait(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): void {
  clearRebalancePoll(tradeId);
  rebalancePollTimers.set(
    tradeId,
    setTimeout(
      () => void pollRebalanceDeposit(db, redis, masterKey, tradeId),
      3_000,
    ),
  );
}

async function pollRebalanceDeposit(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): Promise<void> {
  const trade = await loadTradeById(db, tradeId);
  if (
    !trade ||
    trade.status !== "in_progress" ||
    trade.guided_state !== "awaiting_rebalance_deposit"
  ) {
    return;
  }

  const settings = await loadSettings(db);
  const timeoutMs = numSetting(
    settings,
    "rebalance_deposit_timeout_ms",
    1_800_000,
  );
  const pollMs = numSetting(settings, "rebalance_poll_ms", 8_000);
  const elapsed = Date.now() - trade.started_at;
  if (elapsed > timeoutMs) {
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Добор: timeout",
      failure_reason: `USDT не пришёл за ${(timeoutMs / 60_000).toFixed(0)} мин`,
      notes: "rebalance deposit timeout",
      ended: true,
    });
    return;
  }

  // Refresh withdraw statuses (best-effort)
  const legs = trade.legs?.rebalance ?? [];
  let updatedLegs = legs;
  if (legs.length) {
    updatedLegs = await Promise.all(
      legs.map(async (leg) => {
        if (!leg.withdraw_id || leg.status === "success") return leg;
        try {
          const st = await walletGetWithdrawStatus(
            db,
            masterKey,
            leg.exchange,
            leg.withdraw_id,
          );
          return {
            ...leg,
            status: st.status,
            tx_id: st.txId ?? leg.tx_id,
          };
        } catch {
          return leg;
        }
      }),
    );
    if (JSON.stringify(updatedLegs) !== JSON.stringify(legs)) {
      await updateGuidedTrade(db, redis, tradeId, {
        legs_json: { ...(trade.legs ?? {}), rebalance: updatedLegs },
      });
    }
    if (updatedLegs.some((l) => l.status === "failed")) {
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "needs_attention",
        status: "failed",
        step_label: "Добор: withdraw failed",
        failure_reason: "Вывод USDT отклонён биржей-донором",
        notes: "rebalance withdraw failed",
        ended: true,
      });
      return;
    }
  }

  const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
  const agg = await forceBalancePoll(redis, trade.user_id, prevTaken);
  const buyFree = agg?.exchanges[trade.buy_exchange]?.free_usdt ?? 0;

  // Ready when buy venue has enough free USDT for the round notional
  if (buyFree + 0.05 >= trade.notional_usdt) {
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "buying",
      step_index: 3,
      step_label: "Покупка",
      balance_after_usdt: agg?.total_equity_usdt ?? null,
      notes: `rebalance ok · buy free ${buyFree.toFixed(2)} USDT`,
    });
    void runLiveBuy(db, redis, masterKey, tradeId);
    return;
  }

  await updateGuidedTrade(db, redis, tradeId, {
    step_label: `Ожидание USDT · ${buyFree.toFixed(2)} / ${trade.notional_usdt}`,
  });

  rebalancePollTimers.set(
    tradeId,
    setTimeout(
      () => void pollRebalanceDeposit(db, redis, masterKey, tradeId),
      pollMs,
    ),
  );
}

function clearDepositPoll(tradeId: string): void {
  const t = depositPollTimers.get(tradeId);
  if (t) clearTimeout(t);
  depositPollTimers.delete(tradeId);
}

/**
 * Autopilot must never wait on a human Confirm click mid-round.
 * Re-drive live withdraw whenever an autopilot process sits in
 * awaiting_withdraw_confirm (fee pause / prior API fail / missed auto).
 */
export async function pumpAutopilotWithdrawConfirms(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
): Promise<void> {
  const { listProcesses } = await import("./autopilotProcesses.js");
  const procs = await listProcesses(redis);
  const settings = await loadSettings(db);
  if (!boolSetting(settings, "guided_round_withdraw_execute", false)) return;

  for (const p of procs) {
    if (p.source !== "autopilot" || p.kind !== "guided_round" || !p.trade_id) {
      continue;
    }
    const phase = p.panel?.phase ?? p.state;
    if (phase !== "awaiting_withdraw_confirm") continue;
    const trade = await loadTradeById(db, p.trade_id);
    if (
      !trade ||
      trade.status !== "in_progress" ||
      trade.mode !== "live" ||
      trade.guided_state !== "awaiting_withdraw_confirm"
    ) {
      continue;
    }
    if (!trade.withdraw_address || !(trade.buy_fill_qty ?? 0)) continue;
    opsLog({
      scope: "autopilot",
      message: "auto-confirm withdraw · no human gate",
      tradeId: trade.id,
      symbol: trade.symbol,
      phase: "awaiting_withdraw_confirm",
    });
    void runLiveAssetWithdraw(db, redis, masterKey, trade.id).catch((err) => {
      opsError("autopilot", "auto-confirm withdraw failed", err, {
        tradeId: trade.id,
        phase: "withdrawing",
      });
    });
  }
}

async function runLiveAssetWithdraw(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): Promise<ExecutedTrade | null> {
  if (liveWithdrawInflight.has(tradeId)) {
    return loadTradeById(db, tradeId);
  }
  liveWithdrawInflight.add(tradeId);
  try {
    await assertLiveWritesAllowed(db, "withdraw");
    const trade = await loadTradeById(db, tradeId);
    if (!trade || trade.status !== "in_progress" || trade.mode !== "live") {
      return trade;
    }
    if (trade.guided_state === "awaiting_deposit" && trade.asset_withdraw_id) {
      scheduleAssetDepositWait(db, redis, masterKey, tradeId);
      return trade;
    }

    const asset = trade.symbol.split("/")[0]?.toUpperCase() ?? "";
    const fillQty = trade.buy_fill_qty ?? 0;
    if (!(fillQty > 0) || !asset) {
      throw new WalletApiError("Нет fill qty для вывода");
    }

    let address = trade.withdraw_address;
    let network = trade.withdraw_network ?? trade.network ?? "arbitrum";
    let tag: string | null = trade.legs?.deposit_target?.tag ?? null;

    if (!address) {
      const dep = await walletGetDepositAddress(
        db,
        masterKey,
        trade.sell_exchange,
        asset,
        network,
      );
      await upsertVerifiedAddress(db, dep);
      address = dep.address;
      network = dep.network;
      tag = dep.tag;
    }

    // Allow entry from awaiting_withdraw_confirm (CAS) or already withdrawing.
    if (
      trade.guided_state !== "withdrawing" &&
      trade.guided_state !== "awaiting_withdraw_confirm"
    ) {
      return trade;
    }

    // Fee often taken in base → free < buy_fill_qty (Bybit 131001 if we send fill qty).
    const prevTakenForWd = (await readAggregate(redis))?.taken_at ?? 0;
    const aggForWd = await forceBalancePoll(
      redis,
      trade.user_id,
      prevTakenForWd,
    );
    const freeBase = freeAssetQty(aggForWd, trade.buy_exchange, asset);
    let qty = fillQty;
    if (freeBase > 0) qty = Math.min(qty, freeBase);
    else if ((trade.buy_fee_usdt ?? 0) > 0) {
      qty = Math.max(0, fillQty - (trade.buy_fee_usdt ?? 0));
    }
    if (!(qty > 0)) {
      throw new WalletApiError(`Нет свободного ${asset} для вывода`);
    }

    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "withdrawing",
      step_label: `Вывод ${asset}`,
      withdraw_address: address,
      withdraw_network: network,
    });

    // Idempotent: already have withdraw id — resume deposit watch (fill baseline if missing).
    if (trade.asset_withdraw_id) {
      let legs = trade.legs ?? {};
      if (!legs.deposit_watch) {
        const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
        const aggSnap = await forceBalancePoll(redis, trade.user_id, prevTaken);
        const baselineFree = freeAssetQty(aggSnap, trade.sell_exchange, asset);
        legs = {
          ...legs,
          deposit_watch: {
            asset,
            expect_qty: qty,
            baseline_free: baselineFree,
            sell_exchange: trade.sell_exchange,
            started_at: Date.now(),
          },
        };
      }
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "awaiting_deposit",
        step_label: "Ожидание депозита",
        legs_json: legs,
      });
      scheduleAssetDepositWait(db, redis, masterKey, tradeId);
      return loadTradeById(db, tradeId);
    }

    const wd = await walletWithdrawUsdt(db, masterKey, trade.buy_exchange, {
      asset,
      network,
      networkRaw: "",
      address,
      tag,
      amount: qty,
      clientRequestId: makeRebalanceClientId(tradeId, trade.buy_exchange).replace(
        /^rb/,
        "aw",
      ),
    });

    // Baseline free on sell BEFORE credit arrives — detect deposit by delta.
    const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
    const aggSnap = await forceBalancePoll(redis, trade.user_id, prevTaken);
    const baselineFree = freeAssetQty(aggSnap, trade.sell_exchange, asset);

    const sentAt = Date.now();
    const legs: GuidedTradeLegs = {
      ...(trade.legs ?? {}),
      asset_withdraw: {
        exchange: trade.buy_exchange,
        asset,
        amount: qty,
        network,
        address,
        address_masked: maskAddress(address),
        withdraw_id: wd.withdrawId,
        status: wd.status,
        tx_id: wd.txId,
        sent_at: sentAt,
      },
      deposit_target: {
        exchange: trade.sell_exchange,
        address,
        network,
        tag,
      },
      deposit_watch: {
        asset,
        expect_qty: qty,
        baseline_free: baselineFree,
        sell_exchange: trade.sell_exchange,
        started_at: sentAt,
      },
    };

    const updated = await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "awaiting_deposit",
      step_index: 3,
      step_label: "Ожидание депозита",
      asset_withdraw_id: wd.withdrawId,
      withdraw_address: address,
      withdraw_network: network,
      legs_json: legs,
      notes: `asset withdraw ${wd.withdrawId} · baseline_free ${baselineFree}`,
    });
    opsLog({
      scope: "rounds",
      message: "asset withdraw sent · watching deposit",
      tradeId,
      exchange: trade.buy_exchange,
      symbol: trade.symbol,
      phase: "awaiting_deposit",
      meta: {
        withdrawId: wd.withdrawId,
        expect_qty: qty,
        baseline_free: baselineFree,
        sell_exchange: trade.sell_exchange,
      },
    });
    // Learn: successful API withdraw ⇒ source allowlist for this dest address.
    try {
      await upsertWithdrawAllowlist(db, {
        source: trade.buy_exchange,
        dest: trade.sell_exchange,
        asset,
        network,
        destAddress: address,
        note: `learned from trade ${tradeId}`,
      });
    } catch {
      /* non-fatal */
    }
    scheduleAssetDepositWait(db, redis, masterKey, tradeId);
    return updated;
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : String(err);
    opsError("rounds", "asset withdraw failed", err, {
      tradeId,
      phase: "withdrawing",
    });
    const cur = await loadTradeById(db, tradeId);
    const fillQty = cur?.buy_fill_qty ?? 0;
    const hasWdId = Boolean(cur?.asset_withdraw_id);
    const whitelistFail =
      /verified addresses|131002|whitelist|not equal|destination tag/i.test(
        msg,
      );

    // Address/whitelist rejection with inventory still on buy → auto-unwind.
    if (whitelistFail && fillQty > 0 && !hasWdId && cur) {
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "needs_attention",
        status: "failed",
        step_label: "Вывод: адрес/whitelist — разворот",
        failure_reason: msg.slice(0, 500),
        notes: "asset withdraw whitelist fail → auto unwind",
        ended: true,
      });
      const unwound = await runLiveUnwind(db, redis, masterKey, tradeId, {
        unwindConfirmed: true,
      });
      return unwound.trade ?? (await loadTradeById(db, tradeId));
    }

    // Insufficient balance / race: coins often already on dest (or gone from buy).
    // If buy is empty and sell holds the alt — recover there instead of stalling.
    if (cur && fillQty > 0) {
      const asset =
        cur.symbol.split("/")[0]?.toUpperCase() ?? "";
      const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
      const agg = await forceBalancePoll(redis, cur.user_id, prevTaken);
      const freeBuy = freeAssetQty(agg, cur.buy_exchange, asset);
      const freeSell = freeAssetQty(agg, cur.sell_exchange, asset);
      if (freeBuy < fillQty * 0.15 && freeSell >= fillQty * 0.45) {
        await updateGuidedTrade(db, redis, tradeId, {
          guided_state: "needs_attention",
          status: "failed",
          step_label: "Вывод: остаток на dest — продаём",
          failure_reason: msg.slice(0, 500),
          notes: "withdraw error but inventory on sell venue → recover",
          ended: true,
        });
        const failed = await loadTradeById(db, tradeId);
        if (failed) {
          await recoverTradeStuckInventory({
            db,
            redis,
            masterKey,
            trade: failed,
          });
        }
        return loadTradeById(db, tradeId);
      }
    }

    // Other wd errors: keep round open for Confirm retry or Abort unwind.
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "awaiting_withdraw_confirm",
      status: "in_progress",
      step_label: "Вывод не прошёл · Confirm=повтор / Abort=разворот",
      failure_reason: msg.slice(0, 500),
      notes: "asset withdraw failed — retry or abort",
      ended: false,
    });
    return loadTradeById(db, tradeId);
  } finally {
    liveWithdrawInflight.delete(tradeId);
  }
}

function scheduleAssetDepositWait(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): void {
  clearDepositPoll(tradeId);
  depositPollTimers.set(
    tradeId,
    setTimeout(
      () => void pollAssetDeposit(db, redis, masterKey, tradeId),
      4_000,
    ),
  );
}

function freeAssetQty(
  agg: Awaited<ReturnType<typeof readAggregate>>,
  exchange: ExchangeId,
  asset: string,
): number {
  const ex = agg?.exchanges[exchange];
  if (!ex) return 0;
  const row = ex.assets?.find((a) => a.asset.toUpperCase() === asset.toUpperCase());
  return row?.free ?? 0;
}

/** Min credited fraction of buy fill (covers withdraw network fee). No 50% shortcut. */
const DEPOSIT_CREDIT_RATIO = 0.92;

async function pollAssetDeposit(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
): Promise<void> {
  const trade = await loadTradeById(db, tradeId);
  if (
    !trade ||
    trade.status !== "in_progress" ||
    trade.guided_state !== "awaiting_deposit"
  ) {
    return;
  }

  const settings = await loadSettings(db);
  const timeoutMs = numSetting(settings, "asset_deposit_timeout_ms", 2_700_000);
  const pollMs = numSetting(settings, "asset_deposit_poll_ms", 10_000);
  const watchStarted =
    trade.legs?.deposit_watch?.started_at ?? trade.started_at;
  const elapsed = Date.now() - watchStarted;
  if (elapsed > timeoutMs) {
    opsLog({
      level: "error",
      scope: "rounds",
      message: "asset deposit timeout",
      tradeId,
      symbol: trade.symbol,
      phase: "awaiting_deposit",
      meta: { elapsed_ms: elapsed, timeout_ms: timeoutMs },
    });
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Депозит: timeout",
      failure_reason: `Актив не пришёл за ${(timeoutMs / 60_000).toFixed(0)} мин`,
      notes: "asset deposit timeout",
      ended: true,
    });
    // Coins may sit on buy (never left) or sell (arrived late / race) — free USDT.
    const timedOut = await loadTradeById(db, tradeId);
    if (timedOut) {
      void recoverTradeStuckInventory({
        db,
        redis,
        masterKey,
        trade: timedOut,
      }).catch((err) =>
        opsError("rounds", "deposit-timeout inventory recover failed", err, {
          tradeId,
        }),
      );
    }
    return;
  }

  const asset =
    trade.legs?.deposit_watch?.asset ??
    trade.symbol.split("/")[0]?.toUpperCase() ??
    "";
  const expect =
    trade.legs?.deposit_watch?.expect_qty ?? trade.buy_fill_qty ?? 0;
  const baseline = trade.legs?.deposit_watch?.baseline_free ?? 0;
  const needCredit = expect > 0 ? expect * DEPOSIT_CREDIT_RATIO : 0;

  let wdStatus: string | null = null;
  if (trade.asset_withdraw_id) {
    try {
      const st = await walletGetWithdrawStatus(
        db,
        masterKey,
        trade.buy_exchange,
        trade.asset_withdraw_id,
      );
      wdStatus = st.status;
      if (st.status === "failed") {
        opsLog({
          level: "error",
          scope: "rounds",
          message: "asset withdraw rejected while waiting deposit",
          tradeId,
          phase: "awaiting_deposit",
          meta: { rawStatus: st.rawStatus },
        });
        await updateGuidedTrade(db, redis, tradeId, {
          guided_state: "needs_attention",
          status: "failed",
          step_label: "Вывод отклонён",
          failure_reason: `withdraw ${st.rawStatus}`,
          ended: true,
        });
        const rejected = await loadTradeById(db, tradeId);
        if (rejected) {
          void recoverTradeStuckInventory({
            db,
            redis,
            masterKey,
            trade: rejected,
          }).catch((err) =>
            opsError("rounds", "wd-reject inventory recover failed", err, {
              tradeId,
            }),
          );
        }
        return;
      }
      if (trade.legs?.asset_withdraw) {
        await updateGuidedTrade(db, redis, tradeId, {
          legs_json: {
            ...trade.legs,
            asset_withdraw: {
              ...trade.legs.asset_withdraw,
              status: st.status,
              tx_id: st.txId,
            },
          },
        });
      }
    } catch (err) {
      opsLog({
        level: "warn",
        scope: "rounds",
        message: "withdraw status poll failed",
        tradeId,
        phase: "awaiting_deposit",
        err,
      });
    }
  }

  const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
  const agg = await forceBalancePoll(redis, trade.user_id, prevTaken);
  const free = freeAssetQty(agg, trade.sell_exchange, asset);
  const credited = Math.max(0, free - baseline);
  const creditOk = needCredit > 0 && credited + 1e-12 >= needCredit;

  // Do not sell on pending withdraw even if sell venue already had dust.
  if (wdStatus === "pending") {
    opsLog({
      scope: "rounds",
      message: "deposit wait · withdraw still pending",
      tradeId,
      symbol: trade.symbol,
      phase: "awaiting_deposit",
      meta: { free, baseline, credited, expect, needCredit },
    });
    await updateGuidedTrade(db, redis, tradeId, {
      step_label: `Ожидание ${asset} · вывод в пути · +${credited.toPrecision(4)} / ${needCredit.toPrecision(4)}`,
    });
    depositPollTimers.set(
      tradeId,
      setTimeout(
        () => void pollAssetDeposit(db, redis, masterKey, tradeId),
        pollMs,
      ),
    );
    return;
  }

  if (creditOk && (wdStatus === "success" || wdStatus === "unknown" || !wdStatus)) {
    const sellQty = Math.min(free, Math.max(credited, needCredit));
    const creditedAt = Date.now();
    opsLog({
      scope: "rounds",
      message: "deposit credited · proceeding to sell",
      tradeId,
      exchange: trade.sell_exchange,
      symbol: trade.symbol,
      phase: "selling",
      meta: {
        free,
        baseline,
        credited,
        expect,
        sellQty,
        wdStatus: wdStatus ?? "n/a",
        transfer_ms:
          trade.legs?.deposit_watch?.started_at != null
            ? creditedAt - trade.legs.deposit_watch.started_at
            : null,
      },
    });
    const legsCred: GuidedTradeLegs = {
      ...(trade.legs ?? {}),
      deposit_watch: trade.legs?.deposit_watch
        ? { ...trade.legs.deposit_watch, credited_at: creditedAt }
        : undefined,
    };
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "selling",
      step_index: 4,
      step_label: "Продажа",
      legs_json: legsCred,
      notes: `deposit ok · credited ${credited} (baseline ${baseline}, free ${free}, wd ${wdStatus ?? "n/a"})`,
    });
    void runLiveSell(db, redis, masterKey, tradeId, sellQty > 0 ? sellQty : expect);
    return;
  }

  opsLog({
    scope: "rounds",
    message: "deposit wait · credit insufficient",
    tradeId,
    symbol: trade.symbol,
    phase: "awaiting_deposit",
    meta: {
      free,
      baseline,
      credited,
      expect,
      needCredit,
      wdStatus: wdStatus ?? "n/a",
    },
  });
  await updateGuidedTrade(db, redis, tradeId, {
    step_label: `Ожидание ${asset} · +${credited.toPrecision(4)} / ${needCredit.toPrecision(4)} (free ${free.toPrecision(4)})`,
  });

  depositPollTimers.set(
    tradeId,
    setTimeout(
      () => void pollAssetDeposit(db, redis, masterKey, tradeId),
      pollMs,
    ),
  );
}

async function runLiveSell(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  tradeId: string,
  baseQty: number,
): Promise<void> {
  if (liveSellInflight.has(tradeId)) return;
  liveSellInflight.add(tradeId);
  try {
    await assertLiveWritesAllowed(db, "sell");
    const trade = await loadTradeById(db, tradeId);
    if (!trade || trade.status !== "in_progress" || trade.mode !== "live") {
      return;
    }

    const clientSellId = makeClientOrderId(trade.id, "s");
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "selling",
      step_label: "Продажа",
      client_sell_order_id: clientSellId,
    });

    // BingX deposits land in Fund; spot sell needs Spot (post-2025 split).
    if (trade.sell_exchange === "bingx") {
      const asset = trade.symbol.split("/")[0] ?? "";
      try {
        const moved = await walletEnsureBingxSpotAsset(
          db,
          masterKey,
          asset,
          baseQty,
        );
        if (moved.transferred > 0) {
          opsLog({
            scope: "rounds",
            message: "bingx fund→spot before sell",
            tradeId,
            exchange: "bingx",
            symbol: trade.symbol,
            phase: "selling",
            meta: {
              asset,
              transferred: moved.transferred,
              spotFree: moved.spotFree,
              need: baseQty,
            },
          });
        }
      } catch (fundErr) {
        const fundMsg =
          fundErr instanceof Error ? fundErr.message : String(fundErr);
        await updateGuidedTrade(db, redis, tradeId, {
          guided_state: "needs_attention",
          status: "failed",
          step_label: "BingX Fund→Spot (sell)",
          failure_reason: fundMsg.slice(0, 500),
          notes: "bingx fund transfer before sell failed",
          ended: true,
        });
        const failed = await loadTradeById(db, tradeId);
        if (failed) {
          void recoverTradeStuckInventory({
            db,
            redis,
            masterKey,
            trade: failed,
          }).catch((err) =>
            opsError("rounds", "sell fund→spot recover failed", err, {
              tradeId,
            }),
          );
        }
        return;
      }
    }

    // BloFin deposits land in Funding; spot sell needs Spot.
    if (trade.sell_exchange === "blofin") {
      const asset = trade.symbol.split("/")[0] ?? "";
      try {
        const moved = await walletEnsureBlofinSpotAsset(
          db,
          masterKey,
          asset,
          baseQty,
        );
        if (moved.transferred > 0) {
          opsLog({
            scope: "rounds",
            message: "blofin funding→spot before sell",
            tradeId,
            exchange: "blofin",
            symbol: trade.symbol,
            phase: "selling",
            meta: {
              asset,
              transferred: moved.transferred,
              spotFree: moved.spotFree,
              need: baseQty,
            },
          });
        }
      } catch (fundErr) {
        const fundMsg =
          fundErr instanceof Error ? fundErr.message : String(fundErr);
        await updateGuidedTrade(db, redis, tradeId, {
          guided_state: "needs_attention",
          status: "failed",
          step_label: "BloFin Funding→Spot (sell)",
          failure_reason: fundMsg.slice(0, 500),
          notes: "blofin funding transfer before sell failed",
          ended: true,
        });
        const failed = await loadTradeById(db, tradeId);
        if (failed) {
          void recoverTradeStuckInventory({
            db,
            redis,
            masterKey,
            trade: failed,
          }).catch((err) =>
            opsError("rounds", "sell funding→spot recover failed", err, {
              tradeId,
            }),
          );
        }
        return;
      }
    }

    const order = await spotMarketSell(db, masterKey, trade.sell_exchange, {
      symbol: trade.symbol,
      baseQty,
      clientOrderId: clientSellId,
    });

    if (!(order.filledQty > 0)) {
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "needs_attention",
        status: "failed",
        step_label: "Продажа не исполнена",
        failure_reason: `sell ${order.rawStatus}`,
        ended: true,
      });
      const failed = await loadTradeById(db, tradeId);
      if (failed) {
        void recoverTradeStuckInventory({
          db,
          redis,
          masterKey,
          trade: failed,
        }).catch((err) =>
          opsError("rounds", "sell zero-fill recover failed", err, { tradeId }),
        );
      }
      return;
    }

    const legsSell: GuidedTradeLegs = {
      ...(trade.legs ?? {}),
      sell: {
        client_order_id: order.clientOrderId,
        order_id: order.orderId,
        qty: order.filledQty,
        price: order.avgPrice,
        fee_usdt: order.feeUsdt,
        exchange: trade.sell_exchange,
      },
    };

    const sellDraft: ExecutedTrade = {
      ...trade,
      guided_state: "sell_filled",
      legs: legsSell,
    };
    const { legs: legsSellPnl } = withGuidedPnl(sellDraft);

    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "sell_filled",
      step_label: "Продажа исполнена",
      sell_order_id: order.orderId,
      sell_fill_qty: order.filledQty,
      sell_fill_price: order.avgPrice,
      sell_fee_usdt: order.feeUsdt,
      legs_json: legsSellPnl,
    });

    const prevTaken = (await readAggregate(redis))?.taken_at ?? 0;
    const agg = await forceBalancePoll(redis, trade.user_id, prevTaken);
    const afterSell = await loadTradeById(db, tradeId);
    const settings = await loadSettings(db);
    const { plan, legs: legsEq } = await planAndAttachEqualize({
      db,
      redis,
      trade: afterSell ?? { ...trade, legs: legsSellPnl },
      agg,
    });

    const eqDraft: ExecutedTrade = {
      ...(afterSell ?? sellDraft),
      guided_state: "sell_filled",
      legs: legsEq,
    };
    const { legs: legsEqPnl } = withGuidedPnl(eqDraft);

    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "sell_filled",
      step_label: "Продажа исполнена",
      legs_json: legsEqPnl,
    });

    const sellFallbackPnl =
      order.cumExecValue -
      (trade.buy_fill_price ?? 0) * (trade.buy_fill_qty ?? 0) -
      (trade.buy_fee_usdt ?? 0) -
      order.feeUsdt;

    const wantExecute = shouldExecuteEqualize(settings, plan);
    let needConfirm =
      wantExecute && boolSetting(settings, "equalize_require_confirm", false);
    // Autopilot: never pause for equalize human confirm.
    if (needConfirm) {
      try {
        const { findByTradeId } = await import("./autopilotProcesses.js");
        const proc = await findByTradeId(redis, tradeId);
        if (proc?.source === "autopilot") needConfirm = false;
      } catch {
        /* non-fatal */
      }
    }

    if (wantExecute && needConfirm) {
      await updateGuidedTrade(db, redis, tradeId, {
        guided_state: "sell_filled",
        step_label: "Equalize · confirm",
      });
      return;
    }

    if (wantExecute) {
      void runLiveEqualize(db, redis, masterKey, tradeId);
      return;
    }

    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "reconciling",
      step_label: "Сверка",
    });
    await finishLiveRoundAfterSell({
      db,
      redis,
      trade: afterSell ?? { ...trade, legs: legsEq },
      agg,
      sellFallbackPnl,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    opsError("rounds", "live sell failed", err, {
      tradeId,
      phase: "selling",
    });
    await updateGuidedTrade(db, redis, tradeId, {
      guided_state: "needs_attention",
      status: "failed",
      step_label: "Продажа: ошибка",
      failure_reason: msg.slice(0, 500),
      notes: "live sell failed",
      ended: true,
    });
    const failed = await loadTradeById(db, tradeId);
    if (failed) {
      void recoverTradeStuckInventory({
        db,
        redis,
        masterKey,
        trade: failed,
      }).catch((recErr) =>
        opsError("rounds", "sell-fail inventory recover failed", recErr, {
          tradeId,
        }),
      );
    }
  } finally {
    liveSellInflight.delete(tradeId);
  }
}

export async function resumeLiveRounds(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
): Promise<void> {
  const { rows } = await db.query<TradeRow>(
    `SELECT * FROM executed_trades
     WHERE status = 'in_progress' AND kind = 'guided' AND mode = 'live'
       AND guided_state IN (
         'buying', 'preflight_ok', 'rebalancing', 'awaiting_rebalance_deposit',
         'withdrawing', 'awaiting_deposit', 'selling', 'equalizing',
         'awaiting_equalize_deposits', 'reconciling'
       )`,
  );
  let buys = 0;
  let rebalances = 0;
  let deposits = 0;
  let sells = 0;
  let equalizes = 0;
  for (const row of rows) {
    const trade = rowToTrade(row);
    if (
      trade.guided_state === "rebalancing" ||
      trade.guided_state === "awaiting_rebalance_deposit"
    ) {
      if (trade.guided_state === "awaiting_rebalance_deposit") {
        scheduleRebalanceWait(db, redis, masterKey, trade.id);
      } else {
        void runLiveRebalance(db, redis, masterKey, trade.id);
      }
      rebalances++;
    } else if (
      trade.guided_state === "withdrawing" ||
      trade.guided_state === "awaiting_deposit"
    ) {
      if (trade.guided_state === "awaiting_deposit") {
        scheduleAssetDepositWait(db, redis, masterKey, trade.id);
      } else {
        void runLiveAssetWithdraw(db, redis, masterKey, trade.id);
      }
      deposits++;
    } else if (
      trade.guided_state === "equalizing" ||
      trade.guided_state === "awaiting_equalize_deposits"
    ) {
      if (trade.guided_state === "awaiting_equalize_deposits") {
        scheduleEqualizeWait(db, redis, masterKey, trade.id);
      } else {
        void runLiveEqualize(db, redis, masterKey, trade.id);
      }
      equalizes++;
    } else if (
      trade.guided_state === "selling" ||
      trade.guided_state === "reconciling"
    ) {
      const qty = trade.buy_fill_qty ?? 0;
      void runLiveSell(db, redis, masterKey, trade.id, qty);
      sells++;
    } else {
      void runLiveBuy(db, redis, masterKey, trade.id);
      buys++;
    }
  }
  if (rows.length) {
    console.log(
      `[rounds] resumed live: buys=${buys} rebalances=${rebalances} deposits=${deposits} sells=${sells} equalizes=${equalizes}`,
    );
  }
}


export type StartGuidedRoundResult =
  | { ok: true; trade: ExecutedTrade; preview: RoundPreview }
  | {
      ok: false;
      status: number;
      error: string;
      message: string;
      preview?: RoundPreview;
      trade?: ExecutedTrade | null;
    };

/** Shared start path for POST /api/rounds and autopilot veto (AP4). */
export async function startGuidedRound(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  spreadId: string;
  amountUsdt: number;
  rebalanceMode?: "equal_split" | "pick_sources";
  rebalanceSources?: ExchangeId[];
  warnConfirmed?: boolean;
  source?: "manual" | "autopilot";
}): Promise<StartGuidedRoundResult> {
  const {
    db,
    redis,
    masterKey,
    userId,
    spreadId,
    amountUsdt: amount,
  } = params;

  const preview = await buildRoundPreview({
    db,
    redis,
    masterKey,
    userId,
    spreadId,
    amountUsdt: amount,
    rebalanceMode: params.rebalanceMode ?? "equal_split",
    rebalanceSources: params.rebalanceSources,
    warnConfirmed: Boolean(params.warnConfirmed),
  });
  if ("error" in preview) {
    return {
      ok: false,
      status: preview.status,
      error: preview.error,
      message: preview.message,
    };
  }
  const settingsCd = await loadSettings(db);
  const cooldownS = numSetting(settingsCd, "round_cooldown_s", 30);
  if (cooldownS > 0 && params.source !== "autopilot") {
    const { rows: lastRows } = await db.query<{ started_at: Date }>(
      `SELECT started_at FROM executed_trades
       WHERE user_id = $1 AND kind = 'guided'
       ORDER BY started_at DESC LIMIT 1`,
      [userId],
    );
    const lastAt = lastRows[0]?.started_at
      ? new Date(lastRows[0].started_at).getTime()
      : 0;
    const waitMs = cooldownS * 1000 - (Date.now() - lastAt);
    if (lastAt > 0 && waitMs > 0) {
      return {
        ok: false,
        status: 429,
        error: "cooldown",
        message: `Пауза ${cooldownS}с между кругами · ещё ${(waitMs / 1000).toFixed(0)}с`,
      };
    }
  }
  if (preview.blockers.length) {
    return {
      ok: false,
      status: 409,
      error: "preflight_failed",
      message: preview.blockers[0]!,
      preview,
    };
  }

  const settings = await loadSettings(db);
  const delay = numSetting(settings, "paper_step_delay_ms", 2500);
  const isPaper = preview.mode === "paper";
  const agg = await readAggregate(redis);
  const before = agg?.total_equity_usdt ?? null;

  const spreadLive = await loadSpread(redis, spreadId);
  const book = await loadBook(redis, preview.buy_exchange, preview.symbol);
  const midAtConfirm =
    midFromBook(book) ??
    (spreadLive
      ? (spreadLive.buy_vwap + spreadLive.sell_vwap) / 2
      : null);

  const lockKey = RedisKeys.tradeLock(spreadId);
  const locked = await redis.set(lockKey, userId, "EX", 3600, "NX");
  if (locked !== "OK") {
    const holder = await redis.get(lockKey);
    if (holder !== userId) {
      return {
        ok: false,
        status: 409,
        error: "spread_locked",
        message: "Эта связка уже взята в работу",
      };
    }
  }

  const needsRebal = !!preview.rebalance_plan?.sources?.length;
  const steps = isPaper ? paperSteps(needsRebal) : null;
  const firstState: GuidedRoundState = isPaper
    ? steps![0]!.state
    : needsRebal
      ? "rebalancing"
      : "buying";
  const firstIndex = isPaper ? steps![0]!.index : 1;
  const firstLabel = isPaper
    ? steps![0]!.label
    : needsRebal
      ? "Добор USDT"
      : "Покупка";

  try {
    const startDraft: ExecutedTrade = {
      id: "pending",
      user_id: userId,
      spread_id: spreadId,
      symbol: preview.symbol,
      buy_exchange: preview.buy_exchange,
      sell_exchange: preview.sell_exchange,
      notional_usdt: amount,
      net_pct_at_take: preview.quote?.expected_net_pct ?? null,
      status: "in_progress",
      checklist: {},
      balance_before_usdt: before,
      balance_after_usdt: null,
      realized_pnl_usdt: null,
      balance_warning: null,
      started_at: Date.now(),
      ended_at: null,
      notes: params.source === "autopilot" ? "source=autopilot" : null,
      kind: "guided",
      guided_state: firstState,
      mode: preview.mode,
      network: preview.network,
      network_label: preview.network_label,
      expected_net_usdt: preview.quote?.expected_net_usdt ?? null,
      expected_net_pct: preview.quote?.expected_net_pct ?? null,
      rebalance_plan: preview.rebalance_plan,
      step_index: firstIndex,
      step_label: firstLabel,
      legs: {
        fee_quote: {
          withdraw_fee_usdt: preview.quote?.withdraw_fee_usdt ?? null,
          network: preview.network,
          quoted_at: Date.now(),
        },
      },
      client_buy_order_id: null,
      buy_order_id: null,
      buy_fill_qty: null,
      buy_fill_price: null,
      buy_fee_usdt: null,
      mid_at_confirm: midAtConfirm,
      failure_reason: null,
      unwind_confirm_required: false,
      withdraw_address: null,
      withdraw_network: null,
      asset_withdraw_id: null,
    };
    const { legs: startLegs } = withGuidedPnl(startDraft);
    const { rows } = await db.query<TradeRow>(
      `INSERT INTO executed_trades
         (user_id, spread_id, symbol, buy_exchange, sell_exchange,
          notional_usdt, net_pct_at_take, status, balance_before_usdt,
          kind, guided_state, mode, network, network_label,
          expected_net_usdt, expected_net_pct, rebalance_plan_json,
          step_index, step_label, mid_at_confirm, legs_json, notes)
       VALUES
         ($1,$2,$3,$4,$5,$6,$7,'in_progress',$8,
          'guided',$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19::jsonb,$20)
       RETURNING *`,
      [
        userId,
        spreadId,
        preview.symbol,
        preview.buy_exchange,
        preview.sell_exchange,
        amount,
        preview.quote?.expected_net_pct ?? null,
        before,
        firstState,
        preview.mode,
        preview.network,
        preview.network_label,
        preview.quote?.expected_net_usdt ?? null,
        preview.quote?.expected_net_pct ?? null,
        preview.rebalance_plan
          ? JSON.stringify(preview.rebalance_plan)
          : null,
        firstIndex,
        firstLabel,
        midAtConfirm,
        JSON.stringify(startLegs),
        params.source === "autopilot" ? "source=autopilot" : null,
      ],
    );
    const trade = rowToTrade(rows[0]!);
    await publishTrade(redis, trade, userId);

    if (isPaper) {
      const first = steps![0]!;
      if (!first.awaitConfirm) {
        paperTimers.set(
          trade.id,
          setTimeout(
            () => void advancePaper(db, redis, trade.id, delay),
            delay,
          ),
        );
      }
    } else if (needsRebal) {
      void runLiveRebalance(db, redis, masterKey, trade.id);
    } else {
      void runLiveBuy(db, redis, masterKey, trade.id);
    }
    await audit(db, userId, "guided_round_start", {
      trade_id: trade.id,
      mode: preview.mode,
      amount_usdt: amount,
      symbol: preview.symbol,
      buy_exchange: preview.buy_exchange,
      sell_exchange: preview.sell_exchange,
      network: preview.network,
      needs_rebalance: needsRebal,
      source: params.source ?? "manual",
    });
    try {
      const { syncProcessFromTrade } = await import("./autopilotProcesses.js");
      await syncProcessFromTrade(redis, trade, { db });
      if (params.source === "autopilot") {
        const proc = await (
          await import("./autopilotProcesses.js")
        ).findByTradeId(redis, trade.id);
        if (proc) {
          proc.source = "autopilot";
          await (
            await import("./autopilotProcesses.js")
          ).saveProcess(redis, proc);
        }
      }
    } catch {
      /* non-fatal */
    }
    return { ok: true, trade, preview };
  } catch (err) {
    await redis.del(lockKey);
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("executed_trades_one_active_per_user") ||
      msg.includes("executed_trades_one_active_per_route")
    ) {
      const again = await loadActiveTrade(db, userId);
      return {
        ok: false,
        status: 409,
        error: "already_active",
        message: "Этот маршрут или слот уже занят",
        trade: again,
      };
    }
    return { ok: false, status: 500, error: "start_failed", message: msg };
  }
}


export async function registerRoundRoutes(
  app: FastifyInstance,
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
): Promise<void> {
  app.post<{
    Body: {
      spread_id?: string;
      amount_usdt?: number;
      rebalance?: {
        mode?: "equal_split" | "pick_sources";
        sources?: ExchangeId[];
      };
      warn_confirmed?: boolean;
    };
  }>("/api/rounds/preview", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const spreadId = (req.body?.spread_id ?? "").trim();
    const amount = Number(req.body?.amount_usdt);
    if (!spreadId || !(amount > 0)) {
      return reply.code(400).send({
        error: "invalid_body",
        message: "Нужны spread_id и amount_usdt > 0",
      });
    }
    const preview = await buildRoundPreview({
      db,
      redis,
      masterKey,
      userId: user.id,
      spreadId,
      amountUsdt: amount,
      rebalanceMode: req.body?.rebalance?.mode ?? "equal_split",
      rebalanceSources: req.body?.rebalance?.sources,
      warnConfirmed: Boolean(req.body?.warn_confirmed),
    });
    if ("error" in preview) {
      return reply.code(preview.status).send({
        error: preview.error,
        message: preview.message,
      });
    }
    return { preview };
  });

  app.get("/api/rounds/active", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const trade = await loadActiveTrade(db, user.id);
    return { trade };
  });

  app.get<{ Params: { id: string } }>(
    "/api/rounds/:id",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const { rows } = await db.query<TradeRow>(
        `SELECT * FROM executed_trades WHERE id = $1`,
        [req.params.id],
      );
      const row = rows[0];
      if (!row) {
        return reply
          .code(404)
          .send({ error: "not_found", message: "Круг не найден" });
      }
      if (row.user_id !== user.id) {
        return reply.code(403).send({ error: "forbidden", message: "Чужой круг" });
      }
      return { trade: rowToTrade(row) };
    },
  );

  app.post<{
    Body: {
      spread_id?: string;
      amount_usdt?: number;
      rebalance?: {
        mode?: "equal_split" | "pick_sources";
        sources?: ExchangeId[];
      };
      warn_confirmed?: boolean;
    };
  }>("/api/rounds", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const spreadId = (req.body?.spread_id ?? "").trim();
    const amount = Number(req.body?.amount_usdt);
    if (!spreadId || !(amount > 0)) {
      return reply.code(400).send({
        error: "invalid_body",
        message: "Нужны spread_id и amount_usdt > 0",
      });
    }
    const result = await startGuidedRound({
      db,
      redis,
      masterKey,
      userId: user.id,
      spreadId,
      amountUsdt: amount,
      rebalanceMode: req.body?.rebalance?.mode ?? "equal_split",
      rebalanceSources: req.body?.rebalance?.sources,
      warnConfirmed: Boolean(req.body?.warn_confirmed),
      source: "manual",
    });
    if (!result.ok) {
      return reply.code(result.status).send({
        error: result.error,
        message: result.message,
        preview: result.preview,
        trade: result.trade,
      });
    }
    return { ok: true, trade: result.trade, preview: result.preview };
  });

  app.post<{ Params: { id: string } }>(
    "/api/rounds/:id/confirm-withdraw",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;

      const cur = await loadTradeById(db, req.params.id);
      if (!cur || cur.user_id !== user.id) {
        return reply
          .code(cur ? 403 : 404)
          .send({
            error: cur ? "forbidden" : "not_found",
            message: cur ? "Чужой круг" : "Круг не найден",
          });
      }
      if (cur.status !== "in_progress" || cur.kind !== "guided") {
        return reply
          .code(409)
          .send({ error: "not_active", message: "Круг не активен", trade: cur });
      }

      // Already past confirm — idempotent OK if withdraw in flight / done.
      if (
        cur.guided_state === "withdrawing" ||
        cur.guided_state === "awaiting_deposit" ||
        cur.guided_state === "selling" ||
        cur.asset_withdraw_id
      ) {
        opsLog({
          scope: "rounds",
          message: "confirm-withdraw idempotent replay",
          tradeId: cur.id,
          phase: cur.guided_state ?? undefined,
          meta: { asset_withdraw_id: cur.asset_withdraw_id },
        });
        if (
          cur.mode === "live" &&
          (cur.guided_state === "withdrawing" ||
            cur.guided_state === "awaiting_deposit")
        ) {
          void runLiveAssetWithdraw(db, redis, masterKey, cur.id);
        }
        return { ok: true, trade: cur, idempotent: true };
      }

      if (cur.guided_state !== "awaiting_withdraw_confirm") {
        return reply.code(409).send({
          error: "wrong_state",
          message: "Сейчас не требуется подтверждение вывода",
          trade: cur,
        });
      }

      const settings = await loadSettings(db);
      const routeMaxFee = numSetting(
        settings,
        "route_max_fee_usdt",
        DEFAULT_ROUTE_MAX_FEE_USDT,
      );

      // Live only: fresh fee from exchange (Gate tier spikes) before CAS claim.
      let feeCheck: Awaited<
        ReturnType<typeof refreshAndCheckWithdrawFee>
      > | null = null;
      let withFee = cur;
      if (cur.mode === "live") {
        feeCheck = await refreshAndCheckWithdrawFee({
          redis,
          trade: cur,
          maxFeeUsdt: routeMaxFee,
          by: user.id,
        });
        withFee =
          (await persistWithdrawFeeSnapshot(db, redis, cur, feeCheck)) ?? cur;
        if (!feeCheck.ok) {
          opsLog({
            scope: "rounds",
            message: "confirm-withdraw fee blocked",
            tradeId: cur.id,
            phase: "awaiting_withdraw_confirm",
            meta: {
              error: feeCheck.error,
              fee_usdt: feeCheck.feeUsdt,
              max_fee_usdt: routeMaxFee,
            },
          });
          return reply.code(409).send({
            error: feeCheck.error,
            message: feeCheck.message,
            trade: withFee,
            fee_usdt: feeCheck.feeUsdt,
            max_fee_usdt: routeMaxFee,
          });
        }
      }

      // Atomic claim — second click cannot start a second withdraw.
      const { rows: claimed } = await db.query<TradeRow>(
        `UPDATE executed_trades
         SET guided_state = 'withdrawing',
             step_label = 'Вывод'
         WHERE id = $1
           AND user_id = $2
           AND status = 'in_progress'
           AND kind = 'guided'
           AND guided_state = 'awaiting_withdraw_confirm'
         RETURNING *`,
        [req.params.id, user.id],
      );

      if (!claimed[0]) {
        const again = await loadTradeById(db, req.params.id);
        if (
          again &&
          (again.guided_state === "withdrawing" ||
            again.guided_state === "awaiting_deposit" ||
            again.asset_withdraw_id)
        ) {
          return { ok: true, trade: again, idempotent: true };
        }
        return reply.code(409).send({
          error: "wrong_state",
          message: "Сейчас не требуется подтверждение вывода",
          trade: again,
        });
      }

      const trade = rowToTrade(claimed[0]);
      // Keep fee snapshot on claimed row (CAS did not touch legs_json).
      if (feeCheck && trade.legs?.asset_withdraw) {
        await updateGuidedTrade(db, redis, trade.id, {
          legs_json: {
            ...(trade.legs ?? {}),
            fee_quote: withFee.legs?.fee_quote ?? trade.legs?.fee_quote,
            asset_withdraw: {
              ...trade.legs.asset_withdraw,
              fee_coin: feeCheck.feeCoin,
              fee_usdt: feeCheck.feeUsdt,
              fee_checked_at: feeCheck.checkedAt,
            },
          },
        });
      }
      opsLog({
        scope: "rounds",
        message: "confirm-withdraw claimed",
        tradeId: trade.id,
        symbol: trade.symbol,
        phase: "withdrawing",
        meta: {
          mode: trade.mode,
          qty: trade.buy_fill_qty,
          fee_usdt: feeCheck?.feeUsdt ?? null,
        },
      });

      if (trade.mode === "live") {
        const wdOk = boolSetting(
          settings,
          "guided_round_withdraw_execute",
          false,
        );
        if (!wdOk) {
          await updateGuidedTrade(db, redis, trade.id, {
            guided_state: "awaiting_withdraw_confirm",
            step_label: "Подтвердите вывод",
          });
          return reply.code(409).send({
            error: "withdraw_disabled",
            message:
              "Автовывод выключен. Выведите вручную или остановите круг (разворот).",
            trade: await loadTradeById(db, trade.id),
          });
        }
        if (!trade.withdraw_address && !trade.legs?.deposit_target?.address) {
          await updateGuidedTrade(db, redis, trade.id, {
            guided_state: "awaiting_withdraw_confirm",
            step_label: "Подтвердите вывод",
          });
          return reply.code(409).send({
            error: "no_deposit_address",
            message:
              "Нет verified deposit-адреса на sell-бирже. Проверьте сеть/ключи.",
            trade: await loadTradeById(db, trade.id),
          });
        }
        const updated = await runLiveAssetWithdraw(
          db,
          redis,
          masterKey,
          trade.id,
        );
        await audit(db, user.id, "guided_round_confirm_withdraw", {
          trade_id: trade.id,
          address_masked: trade.legs?.asset_withdraw?.address_masked,
          network: trade.withdraw_network,
          qty: trade.buy_fill_qty,
        });
        return { ok: true, trade: updated };
      }

      const delay = numSetting(settings, "paper_step_delay_ms", 2500);
      paperTimers.set(
        trade.id,
        setTimeout(
          () => void advancePaper(db, redis, trade.id, delay),
          delay,
        ),
      );
      return { ok: true, trade };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/rounds/:id/confirm-equalize",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const { rows } = await db.query<TradeRow>(
        `SELECT * FROM executed_trades WHERE id = $1`,
        [req.params.id],
      );
      const row = rows[0];
      if (!row) {
        return reply
          .code(404)
          .send({ error: "not_found", message: "Круг не найден" });
      }
      if (row.user_id !== user.id) {
        return reply
          .code(403)
          .send({ error: "forbidden", message: "Чужой круг" });
      }
      const trade = rowToTrade(row);
      if (trade.status !== "in_progress" || trade.mode !== "live") {
        return reply.code(409).send({
          error: "wrong_state",
          message: "Equalize confirm только для live in_progress",
          trade,
        });
      }
      if (
        trade.guided_state !== "sell_filled" ||
        trade.step_label !== "Equalize · confirm"
      ) {
        return reply.code(409).send({
          error: "wrong_state",
          message: "Сейчас не требуется confirm equalize",
          trade,
        });
      }
      const settings = await loadSettings(db);
      const plan = trade.legs?.equalize;
      if (!plan || !shouldExecuteEqualize(settings, plan)) {
        return reply.code(409).send({
          error: "equalize_disabled",
          message: "Equalize execute выключен или plan пуст",
          trade,
        });
      }
      void runLiveEqualize(db, redis, masterKey, trade.id);
      await audit(db, user.id, "guided_round_confirm_equalize", {
        trade_id: trade.id,
        legs: plan.legs.length,
      });
      return { ok: true, trade: await loadTradeById(db, trade.id) };
    },
  );

  /** F3.2: skip live equalize after sell → complete round without USDT rebalance. */
  app.post<{ Params: { id: string } }>(
    "/api/rounds/:id/skip-equalize",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const { rows } = await db.query<TradeRow>(
        `SELECT * FROM executed_trades WHERE id = $1`,
        [req.params.id],
      );
      const row = rows[0];
      if (!row) {
        return reply
          .code(404)
          .send({ error: "not_found", message: "Круг не найден" });
      }
      if (row.user_id !== user.id) {
        return reply
          .code(403)
          .send({ error: "forbidden", message: "Чужой круг" });
      }
      const trade = rowToTrade(row);
      if (trade.status !== "in_progress" || trade.mode !== "live") {
        return reply.code(409).send({
          error: "wrong_state",
          message: "Skip equalize только для live in_progress",
          trade,
        });
      }
      if (
        trade.guided_state !== "sell_filled" ||
        trade.step_label !== "Equalize · confirm"
      ) {
        return reply.code(409).send({
          error: "wrong_state",
          message: "Сейчас не требуется confirm equalize",
          trade,
        });
      }
      const prevEq = trade.legs?.equalize;
      const skippedPlan = prevEq
        ? {
            ...prevEq,
            skipped_reason: prevEq.skipped_reason ?? "operator_skip",
            shadow: true,
          }
        : undefined;
      const legs = {
        ...(trade.legs ?? {}),
        ...(skippedPlan ? { equalize: skippedPlan } : {}),
      };
      await updateGuidedTrade(db, redis, trade.id, {
        guided_state: "reconciling",
        step_label: "Сверка · equalize пропущен",
        legs_json: legs,
        notes: "equalize skipped by operator",
      });
      const agg = await readAggregate(redis);
      const refreshed = (await loadTradeById(db, trade.id)) ?? {
        ...trade,
        legs,
      };
      await finishLiveRoundAfterSell({
        db,
        redis,
        trade: refreshed,
        agg,
        sellFallbackPnl: trade.realized_pnl_usdt ?? 0,
      });
      await audit(db, user.id, "guided_round_skip_equalize", {
        trade_id: trade.id,
      });
      return { ok: true, trade: await loadTradeById(db, trade.id) };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { unwind_confirmed?: boolean };
  }>("/api/rounds/:id/abort", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const { rows } = await db.query<TradeRow>(
      `SELECT * FROM executed_trades WHERE id = $1`,
      [req.params.id],
    );
    const row = rows[0];
    if (!row) {
      return reply
        .code(404)
        .send({ error: "not_found", message: "Круг не найден" });
    }
    if (row.user_id !== user.id) {
      return reply.code(403).send({ error: "forbidden", message: "Чужой круг" });
    }
    let trade = rowToTrade(row);
    // Buy-timeout needs_attention may lack buy_fill_qty — reconcile via getOrder
    // without finalizeLiveBuy (avoids racing auto-withdraw).
    if (
      trade.status === "failed" &&
      trade.guided_state === "needs_attention" &&
      trade.mode === "live" &&
      !(trade.buy_fill_qty ?? 0) &&
      trade.client_buy_order_id &&
      !trade.asset_withdraw_id
    ) {
      try {
        const order = await spotGetOrder(
          db,
          masterKey,
          trade.buy_exchange,
          trade.symbol,
          trade.client_buy_order_id,
        );
        if (order && order.filledQty > 0) {
          const legs: GuidedTradeLegs = {
            ...(trade.legs ?? {}),
            buy: {
              client_order_id: order.clientOrderId,
              order_id: order.orderId,
              qty: order.filledQty,
              price: order.avgPrice,
              fee_usdt: order.feeUsdt,
              exchange: trade.buy_exchange,
            },
          };
          await updateGuidedTrade(db, redis, trade.id, {
            buy_fill_qty: order.filledQty,
            buy_fill_price: order.avgPrice,
            buy_fee_usdt: order.feeUsdt,
            buy_order_id: order.orderId,
            client_buy_order_id: order.clientOrderId || trade.client_buy_order_id,
            legs_json: legs,
            guided_state: "needs_attention",
            status: "failed",
            step_label: "Abort: fill найден — разворот",
            notes: "fill reconciled on abort",
            ended: true,
          });
          trade = (await loadTradeById(db, trade.id)) ?? trade;
        }
      } catch {
        /* ignore */
      }
    }
    const recoverUnwind =
      trade.status === "failed" &&
      trade.guided_state === "needs_attention" &&
      trade.mode === "live" &&
      (trade.buy_fill_qty ?? 0) > 0 &&
      !((trade.legs?.sell?.qty ?? 0) > 0 || (trade.legs?.unwind?.qty ?? 0) > 0) &&
      !trade.asset_withdraw_id;
    if (trade.status !== "in_progress" && !recoverUnwind) {
      return reply
        .code(409)
        .send({ error: "not_active", message: "Круг уже завершён" });
    }

    clearPaperTimer(trade.id);
    clearRebalancePoll(trade.id);
    clearDepositPoll(trade.id);
    clearEqualizePoll(trade.id);

    const afterWithdraw = [
      "withdrawing",
      "awaiting_deposit",
      "selling",
      "sell_filled",
      "equalizing",
      "awaiting_equalize_deposits",
      "reconciling",
    ].includes(trade.guided_state ?? "");

    // Live: unwind inventory if buy filled and withdraw not sent
    // (also retry after failed unwind — e.g. fee taken in base asset)
    if (
      trade.mode === "live" &&
      (recoverUnwind ||
        (!afterWithdraw &&
          (trade.guided_state === "awaiting_withdraw_confirm" ||
            trade.guided_state === "buy_filled" ||
            (trade.buy_fill_qty != null && trade.buy_fill_qty > 0))))
    ) {
      const result = await runLiveUnwind(db, redis, masterKey, trade.id, {
        unwindConfirmed: Boolean(req.body?.unwind_confirmed),
      });
      if (!result.ok) {
        const code =
          result.error === "unwind_confirm_required" ? 409 : 500;
        return reply.code(code).send({
          error: result.error,
          message: result.message,
          trade: result.trade,
        });
      }
      const pnl = await computePnlSummary(db, user.id, user.timezone);
      return { ok: true, trade: result.trade, pnl };
    }

    if (trade.mode === "live" && trade.guided_state === "buying") {
      // Cancel path: mark abandoned; if a fill appears later, resume won't auto-buy again
      // (state leaves buying). Best-effort: try unwind if fill already landed.
      const clientId =
        trade.client_buy_order_id ?? makeClientOrderId(trade.id, "b");
      try {
        const order = await spotGetOrder(
          db,
          masterKey,
          trade.buy_exchange,
          trade.symbol,
          clientId,
        );
        if (order && order.filledQty > 0) {
          await finalizeLiveBuy(db, redis, masterKey, trade, order);
          const result = await runLiveUnwind(db, redis, masterKey, trade.id, {
            unwindConfirmed: Boolean(req.body?.unwind_confirmed),
          });
          if (!result.ok) {
            return reply.code(409).send({
              error: result.error,
              message: result.message,
              trade: result.trade,
            });
          }
          const pnl = await computePnlSummary(db, user.id, user.timezone);
          return { ok: true, trade: result.trade, pnl };
        }
      } catch {
        /* ignore — fall through to clean abort */
      }
    }

    const guidedState: GuidedRoundState = afterWithdraw
      ? "needs_attention"
      : "aborted";
    const status: TradeStatus = afterWithdraw ? "failed" : "abandoned";
    const updated = await updateGuidedTrade(db, redis, trade.id, {
      guided_state: guidedState,
      step_label: afterWithdraw ? "Требует внимания" : "Остановлено",
      status,
      realized_pnl_usdt: afterWithdraw ? null : 0,
      notes: afterWithdraw
        ? "abort after withdraw — needs_attention"
        : "aborted by operator",
      ended: true,
    });
    const pnl = await computePnlSummary(db, user.id, user.timezone);
    return { ok: true, trade: updated, pnl };
  });
}
