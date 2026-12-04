import {
  EQUALIZE_EXCHANGES,
  RedisKeys,
  buildEqualizePlan,
  pickTransferRoute,
  type BalancesAggregate,
  type EqualizeExchangeId,
  type EqualizeLeg,
  type EqualizePlan,
  type ExchangeId,
  type WalletAssetStatus,
} from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { audit } from "./db.js";
import { opsLog } from "./opsLog.js";
import {
  walletGetDepositAddress,
  walletWithdrawUsdt,
} from "./wallet/index.js";
import {
  ensureWithdrawAllowlist,
  isPlausibleDepositAddress,
  loadProvenWithdrawRouteKeys,
  provenRouteKey,
} from "./withdrawAllowlist.js";

type SettingsMap = Record<string, unknown>;

function num(cfg: SettingsMap, key: string, fallback: number): number {
  const n = Number(cfg[key]);
  return Number.isFinite(n) ? n : fallback;
}

function bool(cfg: SettingsMap, key: string, fallback: boolean): boolean {
  const v = cfg[key];
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1) return true;
  if (v === "false" || v === 0) return false;
  return fallback;
}

async function loadSettings(db: pg.Pool): Promise<SettingsMap> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  const out: SettingsMap = {};
  for (const r of rows) out[r.key] = r.value_json;
  return out;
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

async function loadUsdtWallet(
  redis: Redis,
  exchange: ExchangeId,
): Promise<WalletAssetStatus | null> {
  const raw = await redis.get(RedisKeys.wallet(exchange, "USDT"));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as WalletAssetStatus;
  } catch {
    return null;
  }
}

/** Stick to rails operators usually whitelist (skip plasma/bera/… fee=0 traps). */
const PREFERRED_USDT_NETS = [
  "aptos",
  "arbitrum",
  "ton",
  "polygon",
  "bsc",
  "optimism",
  "trc20",
] as const;

function netMatches(
  row: { network?: string } | undefined,
  want: string,
): boolean {
  const n = (row?.network ?? "").toLowerCase();
  return n === want || n.startsWith(want);
}

/** Prefer cheapest among preferred USDT rails; fall back to trc20. */
async function pickUsdtEqualizeNetwork(
  redis: Redis,
  from: EqualizeExchangeId,
  to: EqualizeExchangeId,
  notionalUsdt: number,
  maxFeeUsdt: number,
): Promise<{ network: string; fee_usdt: number | null }> {
  const [fromW, toW] = await Promise.all([
    loadUsdtWallet(redis, from),
    loadUsdtWallet(redis, to),
  ]);
  let best: { network: string; fee_usdt: number | null } | null = null;
  for (const net of PREFERRED_USDT_NETS) {
    const fromNet = fromW?.networks?.find(
      (n) => netMatches(n, net) && n.withdraw_enabled !== false,
    );
    const toNet = toW?.networks?.find(
      (n) => netMatches(n, net) && n.deposit_enabled !== false,
    );
    if (!fromNet || !toNet) continue;
    const fee =
      fromNet.withdraw_fee != null && Number.isFinite(fromNet.withdraw_fee)
        ? Number(fromNet.withdraw_fee)
        : null;
    if (fee != null && fee > maxFeeUsdt + 1e-9) continue;
    if (
      !best ||
      (fee != null && (best.fee_usdt == null || fee < best.fee_usdt - 1e-12))
    ) {
      best = { network: net, fee_usdt: fee };
    }
  }
  if (best) return best;
  const route = pickTransferRoute({
    asset: "USDT",
    buyExchange: from,
    sellExchange: to,
    buyWallet: fromW,
    sellWallet: toW,
    priceUsdt: 1,
    notionalUsdt,
    maxFeeUsdt,
  });
  if (route.ok && route.network) {
    return { network: route.network, fee_usdt: route.fee_usdt };
  }
  return { network: "trc20", fee_usdt: null };
}

/** Venues present in balances aggregate (skip offline / not in ENABLED). */
function liveEqualizeExchanges(
  agg: BalancesAggregate | null,
): EqualizeExchangeId[] {
  if (!agg?.exchanges) return [...EQUALIZE_EXCHANGES];
  const live = EQUALIZE_EXCHANGES.filter((ex) => agg.exchanges[ex] != null);
  return live.length >= 2 ? [...live] : [...EQUALIZE_EXCHANGES];
}

/** Cash USDT only — equity free_usdt includes dust alts. */
function freeMap(
  agg: BalancesAggregate | null,
  exchanges: readonly EqualizeExchangeId[] = EQUALIZE_EXCHANGES,
): Record<EqualizeExchangeId, number> {
  const out = {} as Record<EqualizeExchangeId, number>;
  for (const ex of exchanges) {
    const row = agg?.exchanges[ex]?.assets?.find(
      (a) => a.asset.toUpperCase() === "USDT",
    );
    const cash = Number(row?.free);
    out[ex] = Math.max(
      0,
      Number.isFinite(cash)
        ? cash
        : Number(agg?.exchanges[ex]?.free_usdt) || 0,
    );
  }
  return out;
}

async function savePlan(
  redis: Redis,
  userId: string,
  plan: EqualizePlan,
): Promise<void> {
  await redis.set(
    RedisKeys.equalizePlan(userId),
    JSON.stringify(plan),
    "EX",
    86_400,
  );
}

export async function loadEqualizePlan(
  redis: Redis,
  userId: string,
): Promise<EqualizePlan | null> {
  const raw = await redis.get(RedisKeys.equalizePlan(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as EqualizePlan;
  } catch {
    return null;
  }
}

/**
 * Refresh leg statuses from balance deltas vs baselines (after live send).
 * Shadow plans stay shadow; credited when dest free rose ≈ amount.
 */
export async function refreshEqualizeProgress(params: {
  redis: Redis;
  userId: string;
}): Promise<{
  ok: boolean;
  plan: EqualizePlan | null;
  progress: {
    total: number;
    done: number;
    failed: number;
    waiting: number;
    fee_spent_usdt: number;
    fee_est_usdt: number;
  };
  message: string;
}> {
  const plan = await loadEqualizePlan(params.redis, params.userId);
  if (!plan) {
    return {
      ok: false,
      plan: null,
      progress: {
        total: 0,
        done: 0,
        failed: 0,
        waiting: 0,
        fee_spent_usdt: 0,
        fee_est_usdt: 0,
      },
      message: "нет плана выравнивания",
    };
  }

  const agg = await readAggregate(params.redis);
  const exchanges = Object.keys(plan.targets) as EqualizeExchangeId[];
  const free = freeMap(agg, exchanges.length ? exchanges : liveEqualizeExchanges(agg));
  const baselines = plan.baselines ?? plan.free;
  const nextLegs = plan.legs.map((leg) => {
    if (leg.status === "shadow" || leg.status === "failed" || leg.status === "credited") {
      return leg;
    }
    const baseTo = Number(baselines[leg.to]) || 0;
    const nowTo = Number(free[leg.to]) || 0;
    const gained = nowTo - baseTo;
    // credited if dest received most of the leg (fee may sit on source)
    if (gained >= leg.amount_usdt * 0.85 - 1e-6) {
      return { ...leg, status: "credited" as const };
    }
    const started = plan.started_at ?? 0;
    if (
      leg.status === "sent" &&
      started > 0 &&
      Date.now() - started > 45 * 60_000
    ) {
      return { ...leg, status: "failed" as const };
    }
    return leg;
  });

  const feeEst = nextLegs.reduce((s, l) => s + (l.fee_usdt ?? 0), 0);
  const feeSpent = nextLegs
    .filter((l) => l.status === "sent" || l.status === "credited")
    .reduce((s, l) => s + (l.fee_usdt ?? 0), 0);
  const done = nextLegs.filter((l) => l.status === "credited").length;
  const failed = nextLegs.filter((l) => l.status === "failed").length;
  const waiting = nextLegs.filter(
    (l) =>
      l.status === "sent" ||
      l.status === "planned" ||
      l.status === "shadow",
  ).length;

  const next: EqualizePlan = {
    ...plan,
    legs: nextLegs,
    free,
    est_fee_usdt: Math.round(feeEst * 1000) / 1000,
  };
  await savePlan(params.redis, params.userId, next);

  const mode = next.shadow ? "shadow" : "live";
  return {
    ok: true,
    plan: next,
    progress: {
      total: nextLegs.length,
      done,
      failed,
      waiting,
      fee_spent_usdt: Math.round(feeSpent * 1000) / 1000,
      fee_est_usdt: Math.round(feeEst * 1000) / 1000,
    },
    message:
      nextLegs.length === 0
        ? next.skipped_reason
          ? `${mode} · ${next.skipped_reason}`
          : `${mode} · уже ровно`
        : `${mode} · ${done}/${nextLegs.length} ок · fee ~$${feeSpent.toFixed(2)} / est $${feeEst.toFixed(2)}`,
  };
}

/** Admin «Выровнять сейчас» — same planner; shadow by default. */
export async function runManualEqualize(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
  /** Only used when execute flags allow live withdraw. */
  execute?: boolean;
}): Promise<{
  ok: boolean;
  mode: "shadow" | "live";
  plan: EqualizePlan;
  message: string;
}> {
  const { db, redis, masterKey, userId } = params;
  const settings = await loadSettings(db);
  const executeFlag = bool(settings, "guided_round_equalize_execute", false);
  const shadowOnly = bool(settings, "equalize_shadow_only", true);
  const kill = bool(settings, "guided_kill_switch", false);
  const wantLive = params.execute === true && executeFlag && !shadowOnly && !kill;

  const maxFeeUsdt = num(settings, "equalize_max_fee_usdt", 3);
  /** Refuse live if USDT route not proven/operator-confirmed (anti «в никуда»). */
  const requireProven = bool(settings, "equalize_require_proven", true);
  const agg = await readAggregate(redis);
  const exchanges = liveEqualizeExchanges(agg);
  const free = freeMap(agg, exchanges);
  const provenKeys = await loadProvenWithdrawRouteKeys(db);

  // Provisional plan (network placeholder) → refine each leg to cheapest rail.
  const draft = buildEqualizePlan({
    free,
    exchanges,
    minDeltaUsdt: num(settings, "equalize_min_delta_usdt", 10),
    minLegUsdt: num(settings, "equalize_min_leg_usdt", 5),
    maxFeeUsdt,
    maxFeePctOfLeg: num(settings, "equalize_max_fee_pct_of_leg", 1),
    feeBufferUsdt: num(settings, "inventory_fee_buffer_usdt", 2),
    network: "aptos",
    shadow: !wantLive,
  });

  const refinedLegs: EqualizeLeg[] = [];
  let estFee = 0;
  for (const leg of draft.legs) {
    const pick = await pickUsdtEqualizeNetwork(
      redis,
      leg.from,
      leg.to,
      leg.amount_usdt,
      maxFeeUsdt,
    );
    const fee = pick.fee_usdt;
    if (fee != null && fee > maxFeeUsdt + 1e-9) {
      const failPlan: EqualizePlan = {
        ...draft,
        skipped_reason: `fee_high:${leg.from}→${leg.to}:${pick.network}`,
      };
      await savePlan(redis, userId, failPlan);
      return {
        ok: false,
        mode: wantLive ? "live" : "shadow",
        plan: failPlan,
        message: `fee too high ${leg.from}→${leg.to} ${pick.network} ~$${fee}`,
      };
    }

    let destAddress: string | null = null;
    let destTag: string | null = null;
    let networkRaw: string | null = null;
    let addressOk = false;
    let proven = false;
    let blockReason: string | null = null;
    try {
      const deposit = await walletGetDepositAddress(
        db,
        masterKey,
        leg.to,
        "USDT",
        pick.network,
      );
      destAddress = deposit.address?.trim() || null;
      destTag = deposit.tag ?? null;
      networkRaw = deposit.networkRaw || null;
      addressOk = !!destAddress && isPlausibleDepositAddress(destAddress);
      if (!addressOk) {
        blockReason = "bad_deposit_address";
      } else {
        const key = provenRouteKey("USDT", leg.from, leg.to, pick.network);
        proven = key != null && provenKeys.has(key);
        if (requireProven && !proven) {
          blockReason = "not_proven_whitelist";
        }
        // Surface unproven dest address in Settings → Белый список.
        if (!proven) {
          try {
            await ensureWithdrawAllowlist(db, {
              source: leg.from,
              dest: leg.to,
              asset: "USDT",
              network: pick.network,
              destAddress: destAddress!,
              destTag: destTag,
              note: "equalize deposit preview",
            });
          } catch {
            /* ignore allowlist seed errors */
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      blockReason = `deposit_fetch:${msg.slice(0, 80)}`;
    }

    refinedLegs.push({
      ...leg,
      network: pick.network,
      fee_usdt: fee,
      status: wantLive ? "planned" : "shadow",
      dest_address: destAddress,
      dest_tag: destTag,
      network_raw: networkRaw,
      address_ok: addressOk,
      proven,
      block_reason: blockReason,
    });
    if (fee != null) estFee += fee;
  }

  const plan: EqualizePlan = {
    ...draft,
    legs: refinedLegs,
    est_fee_usdt: Math.round(estFee * 1000) / 1000,
    shadow: !wantLive,
  };

  const blocked = refinedLegs.filter((l) => l.block_reason);
  const readyN = refinedLegs.length - blocked.length;

  if (!wantLive) {
    opsLog({
      scope: "equalize",
      message: plan.skipped_reason
        ? `manual shadow skip: ${plan.skipped_reason}`
        : `manual shadow plan ${plan.legs.length} leg(s) · ready ${readyN} · ${exchanges.length} venues`,
      phase: "equalize_manual_shadow",
      meta: {
        est_fee_usdt: plan.est_fee_usdt,
        total_free_usdt: plan.total_free_usdt,
        venues: exchanges,
        legs: plan.legs,
      },
    });
    await audit(db, userId, "equalize_manual_shadow", {
      skipped: plan.skipped_reason ?? null,
      legs: plan.legs.length,
      ready: readyN,
      venues: exchanges.length,
    });
    await savePlan(redis, userId, plan);
    return {
      ok: true,
      mode: "shadow",
      plan,
      message: plan.skipped_reason
        ? `shadow · ${plan.skipped_reason}`
        : blocked.length === 0
          ? `shadow · ${plan.legs.length} leg · ready · fee ≤ $${plan.est_fee_usdt}`
          : `shadow · ${readyN}/${plan.legs.length} ready · ${blocked.length} блок (whitelist/адрес) · fee ≤ $${plan.est_fee_usdt}`,
    };
  }

  if (!plan.legs.length || plan.skipped_reason) {
    await savePlan(redis, userId, plan);
    return {
      ok: false,
      mode: "live",
      plan,
      message: plan.skipped_reason ?? "no_legs",
    };
  }

  if (blocked.length > 0) {
    await savePlan(redis, userId, { ...plan, shadow: true });
    return {
      ok: false,
      mode: "shadow",
      plan: { ...plan, shadow: true },
      message: `live отказ · ${blocked.length} leg без proven/адреса — сначала whitelist, потом снова`,
    };
  }

  const nextLegs = [...plan.legs];
  for (let i = 0; i < nextLegs.length; i++) {
    const leg = nextLegs[i]!;
    // Bybit (and some CEX) rate-limit withdraw create (~10s).
    if (i > 0) {
      await new Promise((r) => setTimeout(r, 12_000));
    }
    try {
      if (!leg.dest_address || !leg.address_ok) {
        throw new Error(leg.block_reason ?? "no_dest_address");
      }
      const hex = Date.now().toString(16).slice(-10);
      const clientId = `eqm${leg.from.slice(0, 1)}${leg.to.slice(0, 1)}${hex}`.slice(
        0,
        32,
      );
      const wd = await walletWithdrawUsdt(db, masterKey, leg.from, {
        asset: "USDT",
        network: leg.network,
        networkRaw: leg.network_raw ?? "",
        address: leg.dest_address,
        tag: leg.dest_tag,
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
      opsLog({
        scope: "equalize",
        message: `live leg failed ${leg.from}→${leg.to}: ${msg.slice(0, 200)}`,
        phase: "equalize_manual_live_fail",
      });
      nextLegs[i] = { ...leg, status: "failed" };
    }
  }

  const livePlan: EqualizePlan = {
    ...plan,
    shadow: false,
    legs: nextLegs,
    started_at: Date.now(),
    baselines: free,
  };
  opsLog({
    scope: "equalize",
    message: `manual live sent ${nextLegs.filter((l) => l.status === "sent").length}/${nextLegs.length} leg(s)`,
    phase: "equalize_manual_live",
    meta: { legs: nextLegs, venues: exchanges },
  });
  await audit(db, userId, "equalize_manual_live", {
    legs: nextLegs.length,
    venues: exchanges.length,
  });
  await savePlan(redis, userId, livePlan);
  const sentN = nextLegs.filter((l) => l.status === "sent").length;
  const failN = nextLegs.filter((l) => l.status === "failed").length;
  return {
    ok: sentN > 0,
    mode: "live",
    plan: livePlan,
    message:
      failN > 0
        ? `live · sent ${sentN}, fail ${failN} · fee est $${livePlan.est_fee_usdt}`
        : `live · sent ${sentN} · fee est $${livePlan.est_fee_usdt}`,
  };
}

/**
 * Pull live USDT deposit addresses for Bybit → each venue and enqueue pending
 * whitelist rows (Settings → Белый список). Does not withdraw.
 */
export async function seedBybitUsdtWhitelistPending(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  source?: EqualizeExchangeId;
}): Promise<{
  ok: true;
  source: EqualizeExchangeId;
  seeded: number;
  failed: Array<{ dest: string; network: string; error: string }>;
}> {
  const source = params.source ?? "bybit";
  const { db, redis, masterKey } = params;
  const settings = await loadSettings(db);
  const maxFeeUsdt = num(settings, "equalize_max_fee_usdt", 3);
  const agg = await readAggregate(redis);
  const exchanges = liveEqualizeExchanges(agg).filter((ex) => ex !== source);
  const provenKeys = await loadProvenWithdrawRouteKeys(db);

  /** Must-show rails for current manual fund / Armed prep (ops checklist). */
  const forceRails: Array<{ dest: EqualizeExchangeId; network: string }> = [
    { dest: "gate", network: "polygon" },
    { dest: "bingx", network: "polygon" },
    { dest: "xt", network: "arbitrum" },
    { dest: "phemex", network: "trc20" },
    { dest: "blofin", network: "polygon" },
    { dest: "okx", network: "trc20" },
    { dest: "bitunix", network: "polygon" },
    { dest: "coinw", network: "polygon" },
  ];

  const jobs = new Map<string, { dest: EqualizeExchangeId; network: string }>();
  for (const dest of exchanges) {
    const pick = await pickUsdtEqualizeNetwork(
      redis,
      source,
      dest,
      100,
      maxFeeUsdt,
    );
    jobs.set(`${dest}|${pick.network}`, { dest, network: pick.network });
  }
  for (const rail of forceRails) {
    if (!exchanges.includes(rail.dest)) continue;
    jobs.set(`${rail.dest}|${rail.network}`, rail);
  }

  let seeded = 0;
  const failed: Array<{ dest: string; network: string; error: string }> = [];
  for (const { dest, network } of jobs.values()) {
    try {
      const deposit = await walletGetDepositAddress(
        db,
        masterKey,
        dest,
        "USDT",
        network,
      );
      const address = deposit.address?.trim() || "";
      if (!isPlausibleDepositAddress(address)) {
        failed.push({ dest, network, error: "bad_deposit_address" });
        continue;
      }
      const key = provenRouteKey("USDT", source, dest, network);
      const proven = key != null && provenKeys.has(key);
      if (proven) continue;
      await ensureWithdrawAllowlist(db, {
        source,
        dest,
        asset: "USDT",
        network,
        destAddress: address,
        destTag: deposit.tag ?? null,
        note: "deposit preview for whitelist",
      });
      seeded += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failed.push({ dest, network, error: msg.slice(0, 120) });
    }
  }

  return { ok: true, source, seeded, failed };
}
