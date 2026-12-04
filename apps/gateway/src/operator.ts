import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { requireAuth } from "./auth.js";

const DEFAULT_CHECKLIST = [
  "Сверить free-баланс на бирже покупки в UI",
  "Купить актив на бирже покупки (кнопка «Купить»)",
  "Проверить сеть вывода (статус с биржи / админ)",
  "Вывести актив на биржу продажи вручную",
  "Дождаться депозита на бирже продажи",
  "Продать актив (кнопка «Продать»)",
  "Зафиксировать результат кнопкой «Завершить» (P&L)",
];

export async function registerOperatorRoutes(
  app: FastifyInstance,
  db: pg.Pool,
): Promise<void> {
  app.get("/api/checklist", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    try {
      const { rows } = await db.query<{ value_json: unknown }>(
        `SELECT value_json FROM app_settings WHERE key = 'trade_checklist'`,
      );
      const raw = rows[0]?.value_json;
      const list = Array.isArray(raw)
        ? raw.filter((x): x is string => typeof x === "string")
        : DEFAULT_CHECKLIST;
      return { checklist: list.length ? list : DEFAULT_CHECKLIST };
    } catch {
      return { checklist: DEFAULT_CHECKLIST };
    }
  });

  /** Operator-readable runtime flags (no secrets). */
  app.get("/api/runtime-flags", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    try {
      const { rows } = await db.query<{ key: string; value_json: unknown }>(
        `SELECT key, value_json FROM app_settings
         WHERE key IN (
           'bal_stale_blocks', 'regulatory_banner', 'gas_high_blocks',
           'guided_round_enabled', 'guided_round_paper',
           'guided_round_spot_execute', 'guided_round_withdraw_execute',
           'guided_round_rebalance_execute', 'guided_kill_switch',
           'warn_notional_usdt', 'max_notional_usdt', 'max_daily_notional_usdt',
           'smoke_max_notional_usdt', 'live_readiness_json'
         )`,
      );
      const map = new Map(rows.map((r) => [r.key, r.value_json]));
      const bannerRaw = map.get("regulatory_banner");
      const warnN = Number(map.get("warn_notional_usdt"));
      const maxN = Number(map.get("max_notional_usdt"));
      const maxD = Number(map.get("max_daily_notional_usdt"));
      const smokeN = Number(map.get("smoke_max_notional_usdt"));
      const readiness = map.get("live_readiness_json");
      const liveGo =
        readiness != null &&
        typeof readiness === "object" &&
        (readiness as { go?: boolean }).go === true;
      return {
        bal_stale_blocks: map.get("bal_stale_blocks") === true,
        gas_high_blocks: map.get("gas_high_blocks") === true,
        regulatory_banner:
          typeof bannerRaw === "string" ? bannerRaw : null,
        guided_round_enabled: map.get("guided_round_enabled") === true,
        guided_round_paper: map.get("guided_round_paper") !== false,
        guided_round_spot_execute:
          map.get("guided_round_spot_execute") === true,
        guided_round_withdraw_execute:
          map.get("guided_round_withdraw_execute") === true,
        guided_round_rebalance_execute:
          map.get("guided_round_rebalance_execute") === true,
        guided_kill_switch: map.get("guided_kill_switch") === true,
        warn_notional_usdt: Number.isFinite(warnN) ? warnN : 100,
        max_notional_usdt: Number.isFinite(maxN) ? maxN : 200,
        max_daily_notional_usdt: Number.isFinite(maxD) ? maxD : 1000,
        smoke_max_notional_usdt: Number.isFinite(smokeN) ? smokeN : 50,
        live_go: liveGo,
      };
    } catch {
      return {
        bal_stale_blocks: false,
        gas_high_blocks: false,
        regulatory_banner: null,
        guided_round_enabled: false,
        guided_round_paper: true,
        guided_round_spot_execute: false,
        guided_round_withdraw_execute: false,
        guided_round_rebalance_execute: false,
        guided_kill_switch: false,
        warn_notional_usdt: 100,
        max_notional_usdt: 200,
        max_daily_notional_usdt: 1000,
        smoke_max_notional_usdt: 50,
        live_go: false,
      };
    }
  });

  /** Persist locale + timezone for VN operator needs. */
  app.patch<{
    Body: { locale?: string; timezone?: string };
  }>("/api/me/locale", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const localeRaw = (req.body?.locale ?? "").toLowerCase();
    const locale =
      localeRaw === "vi" || localeRaw === "en" || localeRaw === "ru"
        ? localeRaw
        : null;
    const timezone = (req.body?.timezone ?? "").trim() || null;
    if (!locale && !timezone) {
      return reply.code(400).send({
        error: "invalid_body",
        message: "Нужен locale и/или timezone",
      });
    }
    const { rows } = await db.query<{
      locale: string;
      timezone: string;
    }>(
      `UPDATE users SET
         locale = COALESCE($2, locale),
         timezone = COALESCE($3, timezone)
       WHERE id = $1
       RETURNING locale, timezone`,
      [user.id, locale, timezone],
    );
    return { ok: true, user: { ...user, ...rows[0] } };
  });

  app.get("/api/prefs", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    try {
      const { rows } = await db.query<{
        muted_json: unknown;
        pinned_json: unknown;
        quiet_mode: boolean;
      }>(
        `SELECT muted_json, pinned_json, quiet_mode
         FROM operator_prefs WHERE user_id = $1`,
        [user.id],
      );
      const row = rows[0];
      return {
        muted: asStringArray(row?.muted_json),
        pinned: asStringArray(row?.pinned_json),
        quiet_mode: row?.quiet_mode ?? false,
      };
    } catch {
      return { muted: [], pinned: [], quiet_mode: false };
    }
  });

  app.put<{
    Body: {
      muted?: string[];
      pinned?: string[];
      quiet_mode?: boolean;
    };
  }>("/api/prefs", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const muted = Array.isArray(req.body?.muted)
      ? req.body.muted.filter((x) => typeof x === "string").slice(0, 200)
      : [];
    const pinned = Array.isArray(req.body?.pinned)
      ? req.body.pinned.filter((x) => typeof x === "string").slice(0, 100)
      : [];
    const quiet = Boolean(req.body?.quiet_mode);
    try {
      await db.query(
        `INSERT INTO operator_prefs (user_id, muted_json, pinned_json, quiet_mode, updated_at)
         VALUES ($1, $2::jsonb, $3::jsonb, $4, now())
         ON CONFLICT (user_id) DO UPDATE SET
           muted_json = EXCLUDED.muted_json,
           pinned_json = EXCLUDED.pinned_json,
           quiet_mode = EXCLUDED.quiet_mode,
           updated_at = now()`,
        [user.id, JSON.stringify(muted), JSON.stringify(pinned), quiet],
      );
      return { ok: true, muted, pinned, quiet_mode: quiet };
    } catch (err) {
      return reply.code(500).send({
        error: "prefs_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}
