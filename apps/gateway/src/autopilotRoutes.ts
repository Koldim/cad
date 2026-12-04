/**
 * Autopilot AP1/AP2 API — stats, shadow log, mode (off/advise only for writes from UI).
 * Armed auto-start is AP4 — rejected here.
 */
import {
  AUTOPILOT_IDLE_TIMEOUTS_MIN,
  EQUALIZE_EXCHANGES,
  EXCHANGE_IDS,
  RedisKeys,
  inventorySkewPct,
  parseAutopilotIdleTimeoutMin,
  parseAutopilotMode,
  parseAutopilotPolicy,
  type AutopilotMode,
  type EqualizeExchangeId,
  type ExchangeHealth,
  type ExchangeId,
  type ExchangeStatus,
} from "@cad/shared";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { audit } from "./db.js";
import { requireAuth } from "./auth.js";
import { loadAutopilotStatsBundle } from "./autopilotStats.js";
import { executeVetoStart } from "./autopilotArmedStart.js";
import {
  deleteProcess,
  getProcess,
  listProcesses,
  pruneStaleProcesses,
  saveProcess,
} from "./autopilotProcesses.js";
import { clearHalt, getHaltInfo } from "./autopilotLearning.js";
import {
  armedIdleDeadline,
  getAutopilotRuntime,
  setAutopilotMode,
  type AutopilotCandidateView,
} from "./autopilotTick.js";
import {
  preflightBlocksArm,
  runAutopilotPreflight,
} from "./autopilotPreflight.js";
import {
  aggregateSkipLog,
  countCompletes,
  countPositiveCompletes,
  getLastEvent,
  sumRealizedPnl,
} from "./autopilotSkipLog.js";
import {
  refreshEqualizeProgress,
  runManualEqualize,
  seedBybitUsdtWhitelistPending,
} from "./equalizeManual.js";
import { liquidateIdleAltsManual } from "./inventoryRecover.js";
import { loadConfig } from "./config.js";
import { totalLegsPnl } from "./legsPnl.js";
import {
  listPendingCexWhitelist,
  markWithdrawAllowlistOperatorConfirmed,
} from "./withdrawAllowlist.js";

function numSetting(
  map: Map<string, unknown>,
  key: string,
  d: number,
): number {
  const v = map.get(key);
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function boolSetting(
  map: Map<string, unknown>,
  key: string,
  d: boolean,
): boolean {
  const v = map.get(key);
  if (v === true || v === false) return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return d;
}

async function loadSettingsMap(db: pg.Pool): Promise<Map<string, unknown>> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  return new Map(rows.map((r) => [r.key, r.value_json]));
}

async function upsertSetting(
  db: pg.Pool,
  key: string,
  value: unknown,
  userId: string,
): Promise<void> {
  await db.query(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE SET
       value_json = EXCLUDED.value_json,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [key, JSON.stringify(value), userId],
  );
}

export function registerAutopilotRoutes(
  app: FastifyInstance,
  db: pg.Pool,
  redis: Redis,
): void {
  // UI heartbeat POSTed Content-Type: application/json with an empty body →
  // Fastify 400 before the handler; veto never got last_heartbeat_by.
  // Strip JSON content-type so an empty body is allowed (handler ignores body).
  app.addHook("onRequest", async (req) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "POST" && path === "/api/autopilot/heartbeat") {
      delete req.headers["content-type"];
      delete req.headers["content-length"];
    }
  });

  app.get("/api/autopilot/status", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const settings = await loadSettingsMap(db);
    const mode = parseAutopilotMode(settings.get("autopilot_mode"));
    const policy = parseAutopilotPolicy(settings.get("autopilot_policy"));
    const idle = parseAutopilotIdleTimeoutMin(
      settings.get("autopilot_idle_timeout_min"),
    );
    const runtime = getAutopilotRuntime();
    const halt = mode === "halt" ? await getHaltInfo(redis) : null;
    const armedAt = mode === "armed" ? runtime.armed_at : null;
    const idleDeadlineAt = armedIdleDeadline(armedAt, idle);
    // Live parser health for Operator Shell dots (same source as Board).
    const exchanges: ExchangeStatus[] = [];
    for (const id of EXCHANGE_IDS) {
      const hash = await redis.hgetall(RedisKeys.exchangeStatus(id));
      const health = (hash.health as ExchangeHealth | undefined) || "down";
      exchanges.push({
        id: id as ExchangeId,
        health,
        ping_ms: hash.ping_ms ? Number(hash.ping_ms) : null,
        last_tick_at: hash.last_tick_at ? Number(hash.last_tick_at) : null,
        last_error: hash.last_error || null,
      });
    }
    return {
      mode,
      policy,
      idle_timeout_min: idle,
      idle_timeout_options: AUTOPILOT_IDLE_TIMEOUTS_MIN,
      armed_at: armedAt,
      idle_deadline_at: idleDeadlineAt,
      exchanges,
      aes_min_score: numSetting(
        settings,
        "autopilot_aes_min_score",
        policy === "learning" ? 50 : 70,
      ),
      min_net_pct: numSetting(
        settings,
        "autopilot_min_net_pct",
        policy === "learning" ? 1.0 : 0.15,
      ),
      max_transfer_p50_ms: numSetting(
        settings,
        "autopilot_max_transfer_p50_ms",
        policy === "learning" ? 60_000 : 0,
      ),
      min_episode_age_ms: numSetting(
        settings,
        "autopilot_min_episode_age_ms",
        policy === "learning" ? 45_000 : 90_000,
      ),
      min_samples: numSetting(
        settings,
        "autopilot_min_samples",
        policy === "learning" ? 4 : 8,
      ),
      veto_ms: numSetting(settings, "autopilot_veto_ms", 0),
      max_concurrent: numSetting(settings, "autopilot_max_concurrent", 2),
      burn_halt_usdt: numSetting(settings, "autopilot_burn_halt_usdt", 5),
      champion_enabled:
        settings.get("autopilot_champion_enabled") === true ||
        settings.get("autopilot_champion_enabled") === "true",
      size_stage: String(settings.get("autopilot_size_stage") ?? "S0").replace(
        /"/g,
        "",
      ),
      careful_floor_net_pct: numSetting(
        settings,
        "autopilot_careful_floor_net_pct",
        0.95,
      ),
      risky_floor_net_pct: numSetting(
        settings,
        "autopilot_risky_floor_net_pct",
        0.75,
      ),
      runtime: {
        ...runtime,
        halt_reason: halt?.reason ?? runtime.halt_reason,
      },
      regime: runtime.regime ?? null,
      champion: runtime.champion ?? null,
      halt,
      auto_start_enabled: mode === "armed",
      midas2: {
        cutover: boolSetting(settings, "midas2_cutover", false),
        live: boolSetting(settings, "midas2_live", false),
        spot_execute: boolSetting(settings, "midas2_spot_execute", false),
        legs_ioc: boolSetting(settings, "midas2_legs_ioc", false),
        shadow: boolSetting(settings, "midas2_shadow", false),
        halt: boolSetting(settings, "midas2_halt", false),
      },
      note:
        mode === "halt"
          ? `Halt: ${halt?.reason ?? "burn/circuit"} · снимите вручную`
          : boolSetting(settings, "midas2_cutover", false)
            ? boolSetting(settings, "midas2_live", false) &&
              boolSetting(settings, "midas2_spot_execute", false)
              ? "MIDAS 2.0 · Legs ON (Авто)"
              : "MIDAS 2.0 · Legs OFF (Выкл)"
            : mode === "armed"
              ? "Авто: сессия до выключения по таймеру; старт с окном отмены 5с"
              : undefined,
    };
  });

  app.get("/api/autopilot/processes", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    await pruneStaleProcesses(db, redis);
    const items = await listProcesses(redis);
    return { items };
  });

  app.post<{ Params: { id: string } }>(
    "/api/autopilot/processes/:id/veto",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const proc = await getProcess(redis, req.params.id);
      if (!proc || proc.kind !== "veto_pending") {
        return reply
          .code(404)
          .send({ error: "not_found", message: "Нет veto-процесса" });
      }
      await deleteProcess(redis, proc.id);
      await audit(db, user.id, "autopilot_veto_cancel", {
        process_id: proc.id,
        spread_id: proc.spread_id,
      });
      return { ok: true };
    },
  );

  /** Force-remove a tray tab (ghost / broken / after failed abort). */
  app.post<{ Params: { id: string } }>(
    "/api/autopilot/processes/:id/dismiss",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const proc = await getProcess(redis, req.params.id);
      if (!proc) {
        return reply
          .code(404)
          .send({ error: "not_found", message: "Вкладка не найдена" });
      }
      await deleteProcess(redis, proc.id);
      await audit(db, user.id, "autopilot_process_dismiss", {
        process_id: proc.id,
        trade_id: proc.trade_id,
        kind: proc.kind,
        symbol: proc.symbol,
      });
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/autopilot/processes/:id/start-now",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const proc = await getProcess(redis, req.params.id);
      if (!proc || proc.kind !== "veto_pending") {
        return reply
          .code(404)
          .send({ error: "not_found", message: "Нет veto-процесса" });
      }
      // Force deadline now
      proc.veto_deadline_at = Date.now() - 1;
      await saveProcess(redis, proc);
      const { loadConfig } = await import("./config.js");
      const cfg = loadConfig();
      const result = await executeVetoStart({
        db,
        redis,
        masterKey: cfg.masterKey,
        processId: proc.id,
      });
      if (!result.ok) {
        return reply.code(409).send({
          error: "start_failed",
          message: result.message,
        });
      }
      return { ok: true, trade_id: result.tradeId };
    },
  );

  app.get("/api/autopilot/metrics", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const settings = await loadSettingsMap(db);
    const bundle = await loadAutopilotStatsBundle(db, {
      lookbackShortMs: numSetting(
        settings,
        "autopilot_lookback_short_ms",
        43_200_000,
      ),
      lookbackLongMs: numSetting(
        settings,
        "autopilot_lookback_long_ms",
        1_209_600_000,
      ),
      minSamples: numSetting(settings, "autopilot_min_samples", 8),
    });
    return {
      as_of: bundle.as_of,
      lookback_short_ms: bundle.lookback_short_ms,
      lookback_long_ms: bundle.lookback_long_ms,
      min_samples: bundle.min_samples,
      transfer_by_network: bundle.transfer_by_network,
    };
  });

  app.get("/api/autopilot/candidates", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const runtime = getAutopilotRuntime();
    return {
      as_of: runtime.last_tick_at,
      mode: runtime.mode,
      candidates: runtime.candidates as AutopilotCandidateView[],
    };
  });

  app.get<{ Querystring: { limit?: string } }>(
    "/api/autopilot/shadow",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
      const { rows } = await db.query(
        `SELECT id, created_at, kind, mode, spread_id, symbol,
                buy_exchange, sell_exchange, network,
                all_in_net_pct, all_in_net_usdt, amount_usdt,
                aes_score, armable, reasons_json, meta_json
         FROM autopilot_shadow_log
         ORDER BY created_at DESC
         LIMIT $1`,
        [limit],
      );
      return { items: rows };
    },
  );

  app.get("/api/autopilot/preflight", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const settings = await loadSettingsMap(db);
    return runAutopilotPreflight({ db, redis, settings });
  });

  /** MIDAS 2.0 stage-1 shadow status (no live orders). */
  app.get("/api/autopilot/midas2-shadow", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const { getMidas2ShadowPublic } = await import("./midas2Shadow.js");
    return getMidas2ShadowPublic();
  });

  /** Enable/disable MIDAS 2.0 shadow flag. */
  app.put<{ Body: { enabled?: boolean } }>(
    "/api/autopilot/midas2-shadow",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const enabled = req.body?.enabled;
      if (typeof enabled !== "boolean") {
        return reply.code(400).send({ error: "enabled boolean required" });
      }
      await db.query(
        `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, now())
         ON CONFLICT (key) DO UPDATE
           SET value_json = EXCLUDED.value_json,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        ["midas2_shadow", JSON.stringify(enabled), user.id],
      );
      await audit(db, user.id, "midas2_shadow", { enabled });
      return { ok: true, midas2_shadow: enabled };
    },
  );

  /** MIDAS 2.0 float gap vs CORE4×7 targets (read-only). */
  app.get("/api/autopilot/midas2-float", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const { getMidas2FloatStatus } = await import("./midas2FloatStatus.js");
    return getMidas2FloatStatus(db, redis);
  });

  /** MIDAS 2.0 float-risk status (stage 2.5 observe loop). */
  app.get("/api/autopilot/midas2-float-risk", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const { getFloatRiskPublic } = await import("./midas2FloatRisk.js");
    return getFloatRiskPublic(db, redis);
  });

  /** Dual KPI glance: arb (shadow would_$) + equity (CORE4 cash+inv) + ship pack. */
  app.get("/api/autopilot/midas2-kpi", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const { getMidas2ShadowPublic } = await import("./midas2Shadow.js");
    const { getMidas2FloatStatus } = await import("./midas2FloatStatus.js");
    const { getFloatRiskPublic } = await import("./midas2FloatRisk.js");
    const { getLegsPublic } = await import("./legsExecutor.js");
    const {
      shipOneLegMeter,
      shipRailFuelSignal,
      shipSizeCapUsdt,
    } = await import("./midas2ShipPack.js");
    const settings = await loadSettingsMap(db);
    const shadow = getMidas2ShadowPublic();
    const floatSt = await getMidas2FloatStatus(db, redis);
    const risk = await getFloatRiskPublic(db, redis);
    const legs = await getLegsPublic(db, redis);
    const equity =
      floatSt.summary.cash_actual_usdt + floatSt.summary.inv_actual_usdt;
    const meter = shipOneLegMeter({
      dual_fill: legs.day?.dual_fill ?? 0,
      one_leg: legs.day?.one_leg ?? 0,
      none: legs.day?.none ?? 0,
    });
    const size = shipSizeCapUsdt({
      profile: meter.profile,
      smokeMaxUsdt: legs.smoke_max_usdt,
      sizeMaxUsdt: legs.size_max_usdt,
      // R1: red-day guard on dual + one_leg realized
      dayPnlUsdt: legs.day ? totalLegsPnl(legs.day) : null,
      dayTakes:
        (legs.day?.dual_fill ?? 0) + (legs.day?.one_leg ?? 0),
    });
    const fuel = shipRailFuelSignal({
      invFrac: floatSt.summary.inv_pct_bank,
      targetFrac: floatSt.inv_frac,
    });
    return {
      arb: {
        would_pnl_usdt_day: shadow.day?.would_pnl_usdt ?? 0,
        would_take: shadow.day?.would_take ?? 0,
        regime: shadow.regime,
        enabled: shadow.enabled,
      },
      equity: {
        usdt: equity,
        cash_usdt: floatSt.summary.cash_actual_usdt,
        inv_usdt: floatSt.summary.inv_actual_usdt,
        inv_pct_bank: floatSt.summary.inv_pct_bank,
        bank_usdt: floatSt.bank_usdt,
      },
      risk: {
        mode: risk.mode,
        index_ret_pct: risk.index_ret_pct,
        hwm_ret_pct: risk.hwm_ret_pct,
        soft_halt_until: risk.soft_halt_until,
        execute_enabled: risk.execute_enabled,
      },
      ship: {
        pack: "SHIP_HONEST",
        profile: meter.profile,
        one_leg: meter,
        rail_fuel: fuel,
        legs_live: legs.live_enabled && legs.spot_execute,
        smoke_max_usdt: legs.smoke_max_usdt,
        size_max_usdt: legs.size_max_usdt,
        quote_cap_usdt: size.cap_usdt,
        size_unlocked: size.unlocked,
        size_note: size.note,
        legs_day: legs.day,
        legs_ioc: legs.legs_ioc,
        cutover: boolSetting(settings, "midas2_cutover", false),
      },
      as_of: Date.now(),
    };
  });

  /** MIDAS 2.0 stage-3 legs status (live flags default off). */
  app.get("/api/autopilot/midas2-legs", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const { getLegsPublic } = await import("./legsExecutor.js");
    return getLegsPublic(db, redis);
  });

  /** Legs board edges for dock «Рынок» (CORE4 · live floor · not AES v0.9). */
  app.get("/api/autopilot/midas2-edges", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const { getLegsBoardEdges } = await import("./legsBoard.js");
    return getLegsBoardEdges(db, redis);
  });

  /** Halt 2.0 enter/clear — does not touch guided kill-switch. */
  app.put<{ Body: { halt?: boolean; reason?: string } }>(
    "/api/autopilot/midas2-halt",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const halt = req.body?.halt;
      if (typeof halt !== "boolean") {
        return reply.code(400).send({ error: "halt boolean required" });
      }
      const {
        enterMidas2Halt,
        clearMidas2Halt,
        setMidas2HaltSetting,
      } = await import("./legsHalt.js");
      await setMidas2HaltSetting(db, halt, user.id);
      const info = halt
        ? await enterMidas2Halt(
            redis,
            req.body?.reason?.trim() || "operator halt",
          )
        : await clearMidas2Halt(redis);
      await audit(db, user.id, "midas2_halt", info);
      return { ok: true, ...info };
    },
  );

  /** Legs 2.0 live rubrik: midas2_live + midas2_spot_execute together. */
  app.put<{ Body: { live?: boolean } }>(
    "/api/autopilot/midas2-live",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const live = req.body?.live;
      if (typeof live !== "boolean") {
        return reply.code(400).send({ error: "live boolean required" });
      }
      await upsertSetting(db, "midas2_live", live, user.id);
      await upsertSetting(db, "midas2_spot_execute", live, user.id);
      // Keep FAB mode in sync under cutover (advise unused).
      if (boolSetting(await loadSettingsMap(db), "midas2_cutover", false)) {
        const mode = live ? "armed" : "off";
        await upsertSetting(db, "autopilot_mode", mode, user.id);
        await setAutopilotMode(db, redis, mode);
      }
      await audit(db, user.id, "midas2_live", { live });
      return {
        ok: true,
        live,
        midas2_live: live,
        midas2_spot_execute: live,
      };
    },
  );

  /** Operator Shell / board: session skip aggregates + last event. */
  app.get("/api/autopilot/session-summary", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const settings = await loadSettingsMap(db);
    const mode = parseAutopilotMode(settings.get("autopilot_mode"));
    const policy = parseAutopilotPolicy(settings.get("autopilot_policy"));
    const runtime = getAutopilotRuntime();
    const armedAt = mode === "armed" ? runtime.armed_at : null;
    const sinceMs = armedAt ?? Date.now() - 3_600_000;
    const cutover = boolSetting(settings, "midas2_cutover", false);

    let skew_pct: number | null = null;
    try {
      const raw = await redis.get(RedisKeys.balancesAggregate);
      if (raw) {
        const agg = JSON.parse(raw) as {
          exchanges?: Record<string, { free_usdt?: number }>;
        };
        const free = {} as Record<EqualizeExchangeId, number>;
        for (const ex of EQUALIZE_EXCHANGES) {
          free[ex] = Math.max(0, Number(agg.exchanges?.[ex]?.free_usdt) || 0);
        }
        skew_pct = inventorySkewPct(free);
      }
    } catch {
      /* ignore */
    }

    // MIDAS 2.0 cutover: daily stats = Legs day + E1 filter (not AES guided rail).
    if (cutover) {
      const { getLegsPublic } = await import("./legsExecutor.js");
      const { getMidas2ShadowPublic } = await import("./midas2Shadow.js");
      const legs = await getLegsPublic(db, redis);
      const shadow = getMidas2ShadowPublic();
      const day = legs.day;
      const takes =
        (day?.dual_fill ?? 0) + (day?.one_leg ?? 0) + (day?.none ?? 0);
      const liveMin = numSetting(settings, "midas2_legs_live_min_nr", 0.4);
      const skip_top =
        shadow.regime === "quiet"
          ? `E1 ≥${liveMin.toFixed(2)} · quiet`
          : `E1 ≥${liveMin.toFixed(2)} · ${shadow.regime}`;
      // Ignore legacy guided "armed · waiting edge" under cutover.
      const stored = await getLastEvent(redis);
      const last_event =
        legs.halted
          ? `legs halt · ${legs.halt_reason ?? "—"}`
          : stored && /legs|midas2|E1|hedge/i.test(stored)
            ? stored
            : takes > 0
              ? `legs · dual ${day?.dual_fill ?? 0} / one ${day?.one_leg ?? 0}`
              : mode === "armed"
                ? "legs · waiting E1 edge"
                : "—";
      return {
        mode,
        policy,
        armed_at: armedAt,
        armable_n: shadow.day?.would_take ?? 0,
        last_event,
        completes_positive_7d: day?.dual_fill ?? 0,
        completes_session: (day?.dual_fill ?? 0) + (day?.one_leg ?? 0),
        pnl_24h: day?.pnl_usdt ?? 0,
        earn_ready: false,
        earn_label: legs.ship_profile ?? "SHIP_WARMUP",
        // R6: E1 skip = E1-eligible shadow picks − live attempts (not raw shadow)
        skip_by_reason: {
          e1: Math.max(0, (shadow.day?.would_take_e1 ?? 0) - takes),
        },
        skip_top,
        skip_n: Math.max(0, (shadow.day?.would_take_e1 ?? 0) - takes),
        skew_pct,
        midas2: true,
        legs_day: day,
        as_of: Date.now(),
      };
    }

    const skips = await aggregateSkipLog(redis, sinceMs);
    const last_event =
      (await getLastEvent(redis)) ??
      (runtime.armable_n > 0
        ? `armable · ${runtime.armable_n}`
        : mode === "armed"
          ? "armed · waiting edge"
          : "—");

    const lookbackMs = 7 * 86_400_000;
    const dayMs = 86_400_000;
    let completes_positive_7d = 0;
    let completes_session = 0;
    let pnl_24h: number | null = null;
    try {
      completes_positive_7d = await countPositiveCompletes(
        db,
        Date.now() - lookbackMs,
      );
    } catch (err) {
      req.log.warn({ err }, "countPositiveCompletes failed");
    }
    try {
      completes_session = await countCompletes(db, sinceMs);
    } catch (err) {
      req.log.warn({ err }, "countCompletes session failed");
    }
    try {
      pnl_24h = await sumRealizedPnl(db, Date.now() - dayMs);
    } catch (err) {
      req.log.warn({ err }, "sumRealizedPnl failed");
    }
    const earn_ready = completes_positive_7d >= 4 && policy === "learning";

    return {
      mode,
      policy,
      armed_at: armedAt,
      armable_n: runtime.armable_n,
      last_event,
      completes_positive_7d,
      completes_session,
      pnl_24h,
      earn_ready,
      earn_label: policy === "learning" ? "Learning" : "Earn",
      skip_by_reason: skips.skip_by_reason,
      skip_top: skips.skip_top,
      skip_n: skips.n,
      skew_pct,
      midas2: false,
      as_of: Date.now(),
    };
  });

  /**
   * USDT equalize preview (shadow) or live if flags allow.
   * Default execute=false — same safety as admin equalize-now.
   */
  app.post<{ Body: { execute?: boolean } }>(
    "/api/autopilot/equalize",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      try {
        const cfg = loadConfig();
        const result = await runManualEqualize({
          db,
          redis,
          masterKey: cfg.masterKey,
          userId: user.id,
          execute: req.body?.execute === true,
        });
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.code(500).send({
          ok: false,
          error: "equalize_failed",
          message: msg.slice(0, 500),
        });
      }
    },
  );

  /** Progress of last equalize plan (legs / fees / credited). */
  app.get("/api/autopilot/equalize", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    try {
      return await refreshEqualizeProgress({
        redis,
        userId: user.id,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(500).send({
        ok: false,
        error: "equalize_status_failed",
        message: msg.slice(0, 500),
      });
    }
  });

  /**
   * Manual lever: market-sell idle alts → USDT (when auto recover/sweep missed).
   * Skips inventory of in_progress guided rounds. Uses book mid if rate=0.
   */
  app.post<{ Body: { min_usdt?: number } }>(
    "/api/autopilot/liquidate-alts",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      try {
        const cfg = loadConfig();
        const minUsdt = Math.max(
          0.1,
          Math.min(50, Number(req.body?.min_usdt) || 0.5),
        );
        const result = await liquidateIdleAltsManual({
          db,
          redis,
          masterKey: cfg.masterKey,
          userId: user.id,
          minUsdt,
        });
        await audit(db, user.id, "autopilot_liquidate_alts", {
          sold_n: result.sold_n,
          usdt_approx: result.usdt_approx,
          min_usdt: minUsdt,
          results: result.results.slice(0, 40),
        });
        return {
          ok: true,
          ...result,
          message:
            result.sold_n > 0
              ? `продано ${result.sold_n} · ~$${result.usdt_approx.toFixed(2)}`
              : "нечего продавать (или всё пыль / в круге)",
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.code(500).send({
          ok: false,
          error: "liquidate_failed",
          message: msg.slice(0, 500),
        });
      }
    },
  );

  /**
   * Operator clear of burn/circuit Halt (phone-friendly).
   * Resets halt + burn window and returns mode to advise.
   */
  app.post("/api/autopilot/clear-halt", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const before = await getHaltInfo(redis);
    await clearHalt(redis);
    await upsertSetting(db, "autopilot_mode", "advise", user.id);
    await setAutopilotMode(db, redis, "advise");
    await audit(db, user.id, "autopilot_clear_halt", {
      previous_reason: before?.reason ?? null,
      previous_burn_usdt: before?.burn_usdt ?? null,
    });
    return {
      ok: true,
      mode: "advise" as AutopilotMode,
      cleared: before != null,
      previous_reason: before?.reason ?? null,
    };
  });

  /** Pending CEX whitelist actions — address + asset + network + exchange to add on. */
  app.get("/api/autopilot/whitelist-pending", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const items = await listPendingCexWhitelist(db);
    return { items };
  });

  /**
   * Fetch live USDT deposit addresses (Bybit → venues) into pending whitelist
   * for Settings → Белый список. No withdraw.
   */
  app.post("/api/autopilot/whitelist-pending/refresh", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const cfg = loadConfig();
    try {
      const result = await seedBybitUsdtWhitelistPending({
        db,
        redis,
        masterKey: cfg.masterKey,
      });
      const items = await listPendingCexWhitelist(db);
      await audit(db, user.id, "withdraw_allowlist_seed_refresh", {
        source: result.source,
        seeded: result.seeded,
        failed: result.failed.length,
      });
      return { ...result, items };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(500).send({
        error: "whitelist_refresh_failed",
        message: msg.slice(0, 300),
      });
    }
  });

  /**
   * Operator tapped «Добавил» after whitelisting on CEX.
   * Marks allowlist row proven (note) — does not change Armed / policy / balances.
   */
  app.post<{ Params: { id: string } }>(
    "/api/autopilot/whitelist-pending/:id/added",
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const row = await markWithdrawAllowlistOperatorConfirmed(
        db,
        req.params.id,
      );
      if (!row) {
        return reply.code(404).send({ error: "not_found" });
      }
      await audit(db, user.id, "withdraw_allowlist_operator_confirmed", {
        id: row.id,
        source: row.source_exchange,
        dest: row.dest_exchange,
        asset: row.asset,
        network: row.network,
      });
      return {
        ok: true,
        item: {
          id: row.id,
          add_on: row.source_exchange,
          dest: row.dest_exchange,
          asset: row.asset,
          network: row.network,
          address: row.dest_address,
          tag: row.dest_tag ?? null,
        },
      };
    },
  );

  app.put<{
    Body: {
      mode?: string;
      idle_timeout_min?: number;
      policy?: string;
      /** Parallel guided rounds while Armed (1–12). Same as board autopilot. */
      max_concurrent?: number;
      /** Learning/Earn AES floor — operator shell stepper (no redeploy). */
      aes_min_score?: number;
      /** Min all-in net % — operator shell stepper. */
      min_net_pct?: number;
      /** Skip preflight block when entering Armed (operator override). */
      force?: boolean;
    };
  }>("/api/autopilot/mode", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;

    const settings = await loadSettingsMap(db);
    let mode = parseAutopilotMode(settings.get("autopilot_mode"));
    let policy = parseAutopilotPolicy(settings.get("autopilot_policy"));
    let idle = parseAutopilotIdleTimeoutMin(
      settings.get("autopilot_idle_timeout_min"),
    );
    let maxConcurrent = Math.max(
      1,
      Math.min(12, numSetting(settings, "autopilot_max_concurrent", 2)),
    );

    if (req.body?.mode != null) {
      let next = parseAutopilotMode(req.body.mode);
      if (next === "halt") {
        return reply.code(400).send({
          error: "halt_reserved",
          message: "Halt выставляет система (burn/circuit), не оператор",
        });
      }
      // Leaving Halt → clear reason (re-arm only manual)
      if (mode === "halt" && (next === "advise" || next === "armed" || next === "off")) {
        await clearHalt(redis);
      }

      const cutover = boolSetting(settings, "midas2_cutover", false);
      // Under MIDAS 2.0 cutover: FAB drives Legs flags; skip v0.9 preflight.
      // advise → treated as Legs off (no separate "listen" trade mode).
      if (cutover && next === "advise") {
        next = "off";
      }
      if (next === "armed" && mode !== "armed" && !cutover) {
        if (policy === "learning") {
          await upsertSetting(db, "autopilot_min_samples", 4, user.id);
          settings.set("autopilot_min_samples", 4);
        }
        const report = await runAutopilotPreflight({ db, redis, settings });
        const gate = preflightBlocksArm(report);
        if (gate.block && !req.body?.force) {
          return reply.code(409).send({
            error: "preflight_blocked",
            message: gate.message,
            preflight: report,
          });
        }
      }

      mode = next;
      await upsertSetting(db, "autopilot_mode", mode, user.id);
      // armed_at refreshes only when entering Авто (not on every heartbeat/tick)
      await setAutopilotMode(db, redis, mode);
      if (cutover && (mode === "armed" || mode === "off")) {
        const live = mode === "armed";
        await upsertSetting(db, "midas2_live", live, user.id);
        await upsertSetting(db, "midas2_spot_execute", live, user.id);
      }
      // Veto create needs last_heartbeat_by; seed it on arm so a broken
      // heartbeat body cannot block the whole Авто session.
      if (mode === "armed") {
        const rtArmed = getAutopilotRuntime();
        rtArmed.last_heartbeat_at = Date.now();
        rtArmed.last_heartbeat_by = user.id;
        await redis.set(
          "autopilot:heartbeat",
          JSON.stringify({
            at: rtArmed.last_heartbeat_at,
            by: user.id,
          }),
          "EX",
          120,
        );
      }
    }

    if (req.body?.idle_timeout_min != null) {
      idle = parseAutopilotIdleTimeoutMin(req.body.idle_timeout_min);
      await upsertSetting(db, "autopilot_idle_timeout_min", idle, user.id);
    }

    if (req.body?.policy != null) {
      policy = parseAutopilotPolicy(req.body.policy);
      await upsertSetting(db, "autopilot_policy", policy, user.id);
      // Apply learning/strict threshold presets (operator can still override later)
      if (policy === "learning") {
        // Earn density: sticky45 + min_net 1.0% + rail≤60s (offline ~10–12%/mo
        // ops-adj vs ~2% on sticky90/1.2%). AES 50 kept.
        await upsertSetting(db, "autopilot_aes_min_score", 50, user.id);
        await upsertSetting(db, "autopilot_min_net_pct", 1.0, user.id);
        await upsertSetting(db, "autopilot_min_episode_age_ms", 45_000, user.id);
        await upsertSetting(db, "autopilot_max_transfer_p50_ms", 60_000, user.id);
        // Soft-ban off by default — operator may set manually.
        await upsertSetting(db, "autopilot_asset_soft_ban", [], user.id);
        await upsertSetting(db, "autopilot_min_samples", 4, user.id);
        settings.set("autopilot_aes_min_score", 50);
        settings.set("autopilot_min_net_pct", 1.0);
        settings.set("autopilot_min_episode_age_ms", 45_000);
        settings.set("autopilot_max_transfer_p50_ms", 60_000);
        settings.set("autopilot_asset_soft_ban", []);
      } else {
        await upsertSetting(db, "autopilot_aes_min_score", 70, user.id);
        await upsertSetting(db, "autopilot_min_samples", 8, user.id);
      }
    }

    if (req.body?.max_concurrent != null) {
      const n = Math.round(Number(req.body.max_concurrent));
      if (!Number.isFinite(n) || n < 1 || n > 12) {
        return reply.code(400).send({
          error: "bad_max_concurrent",
          message: "Параллельных кругов: 1–12",
        });
      }
      maxConcurrent = n;
      await upsertSetting(db, "autopilot_max_concurrent", maxConcurrent, user.id);
    }

    let aesMin = numSetting(
      settings,
      "autopilot_aes_min_score",
      policy === "learning" ? 50 : 70,
    );
    if (req.body?.aes_min_score != null) {
      const n = Math.round(Number(req.body.aes_min_score));
      const lo = policy === "learning" ? 35 : 50;
      const hi = policy === "learning" ? 60 : 90;
      if (!Number.isFinite(n) || n < lo || n > hi) {
        return reply.code(400).send({
          error: "bad_aes_min",
          message: `Мин. оценка: ${lo}–${hi}`,
        });
      }
      aesMin = n;
      await upsertSetting(db, "autopilot_aes_min_score", aesMin, user.id);
      settings.set("autopilot_aes_min_score", aesMin);
    }

    let minNet = numSetting(
      settings,
      "autopilot_min_net_pct",
      policy === "learning" ? 1.0 : 0.15,
    );
    const championOn =
      settings.get("autopilot_champion_enabled") === true ||
      settings.get("autopilot_champion_enabled") === "true";
    // Dual floors + V0-BG own the edge — ignore legacy min_net writes while champion on.
    if (req.body?.min_net_pct != null && !championOn) {
      const n = Math.round(Number(req.body.min_net_pct) * 100) / 100;
      if (!Number.isFinite(n) || n < 0.15 || n > 1.5) {
        return reply.code(400).send({
          error: "bad_min_net",
          message: "Мин. чистая: 0.15–1.5%",
        });
      }
      minNet = n;
      await upsertSetting(db, "autopilot_min_net_pct", minNet, user.id);
      settings.set("autopilot_min_net_pct", minNet);
    }

    const rt = getAutopilotRuntime();
    const armedAt = mode === "armed" ? rt.armed_at : null;
    await audit(db, user.id, "autopilot_mode", {
      mode,
      policy,
      idle_timeout_min: idle,
      max_concurrent: maxConcurrent,
      aes_min_score: aesMin,
      min_net_pct: minNet,
      armed_at: armedAt,
    });
    return {
      ok: true,
      mode,
      policy,
      idle_timeout_min: idle,
      max_concurrent: maxConcurrent,
      aes_min_score: aesMin,
      min_net_pct: minNet,
      armed_at: armedAt,
      idle_deadline_at: armedIdleDeadline(armedAt, idle),
      auto_start_enabled: mode === "armed",
      note:
        mode === "armed"
          ? policy === "learning"
            ? "Авто · обучение: мягче пороги, сумма по балансу/стакану"
            : "Авто · строгий: полные пороги"
          : "Советы: только подсказки",
    };
  });

  /**
   * Optional presence ping from open UI — attributes veto/audit to operator.
   * Does NOT keep or kill Armed (session ends only via Advise/Off/Halt/burn).
   */
  app.post<{ Body?: Record<string, unknown> }>(
    "/api/autopilot/heartbeat",
    {
      // Allow empty / missing JSON body (UI used to POST with Content-Type and no body → 400).
      bodyLimit: 1024,
    },
    async (req, reply) => {
      const user = await requireAuth(req, reply, db);
      if (!user) return;
      const runtime = getAutopilotRuntime();
      runtime.last_heartbeat_at = Date.now();
      runtime.last_heartbeat_by = user.id;
      await redis.set(
        "autopilot:heartbeat",
        JSON.stringify({ at: runtime.last_heartbeat_at, by: user.id }),
        "EX",
        3600,
      );
      return { ok: true, at: runtime.last_heartbeat_at };
    },
  );
}

export type { AutopilotMode };
