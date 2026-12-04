import type pg from "pg";
import { applyGoDecision, loadLiveReadiness, saveLiveReadiness } from "./readiness.js";
import { opsLog } from "./opsLog.js";
import { audit } from "./db.js";

type SettingsMap = Record<string, unknown>;

function num(cfg: SettingsMap, key: string, fallback: number): number {
  const n = Number(cfg[key]);
  return Number.isFinite(n) ? n : fallback;
}

function str(cfg: SettingsMap, key: string, fallback: string): string {
  const v = cfg[key];
  return typeof v === "string" ? v : fallback;
}

async function loadSettings(db: pg.Pool): Promise<SettingsMap> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  const out: SettingsMap = {};
  for (const r of rows) out[r.key] = r.value_json;
  return out;
}

/**
 * If feed incidents or needs_attention spike → revoke Go (default) or suggest kill.
 * Idempotent within cooldown via ops log + go already false.
 */
export async function evaluateCircuitBreaker(db: pg.Pool): Promise<{
  tripped: boolean;
  reason?: string;
  action?: string;
}> {
  const settings = await loadSettings(db);
  const feedN = num(settings, "circuit_feed_incidents_n", 3);
  const feedWin = num(settings, "circuit_feed_window_s", 900);
  const attnN = num(settings, "circuit_needs_attention_n", 3);
  const attnWin = num(settings, "circuit_needs_attention_window_s", 3600);
  const action = str(settings, "circuit_action", "revoke_go");

  const feedSince = new Date(Date.now() - feedWin * 1000);
  const attnSince = new Date(Date.now() - attnWin * 1000);

  const [feed, attn] = await Promise.all([
    db.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM exchange_health_events
       WHERE taken_at >= $1
         AND to_health IN ('down', 'reconnecting')`,
      [feedSince],
    ).catch(() => ({ rows: [{ c: "0" }] })),
    db.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM executed_trades
       WHERE kind = 'guided'
         AND guided_state = 'needs_attention'
         AND COALESCE(ended_at, started_at) >= $1`,
      [attnSince],
    ),
  ]);

  const feedCount = Number(feed.rows[0]?.c ?? 0);
  const attnCount = Number(attn.rows[0]?.c ?? 0);

  let reason: string | null = null;
  if (feedCount >= feedN) {
    reason = `circuit: feed incidents ${feedCount}≥${feedN} / ${feedWin}s`;
  } else if (attnCount >= attnN) {
    reason = `circuit: needs_attention ${attnCount}≥${attnN} / ${attnWin}s`;
  }
  if (!reason) return { tripped: false };

  opsLog({
    scope: "circuit",
    message: reason,
    level: "warn",
    meta: { feedCount, attnCount, action },
  });

  // log_only / off / none — observe only, never auto-revoke Go or kill
  if (
    action === "log_only" ||
    action === "off" ||
    action === "none" ||
    action === "observe"
  ) {
    await audit(db, null, "circuit_trip_log_only", { reason, action });
    return { tripped: true, reason, action: "log_only" };
  }

  if (action === "kill_switch") {
    await db.query(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES ('guided_kill_switch', 'true'::jsonb, now())
       ON CONFLICT (key) DO UPDATE
         SET value_json = 'true'::jsonb, updated_at = now()`,
    );
    await audit(db, null, "circuit_kill_switch", { reason });
    return { tripped: true, reason, action };
  }

  // default: revoke_go
  const readiness = await loadLiveReadiness(db);
  if (!readiness.go) {
    return { tripped: true, reason, action: "revoke_go_already_off" };
  }
  const decided = applyGoDecision(readiness, false, "circuit", reason);
  if (decided.ok) {
    await saveLiveReadiness(db, decided.readiness, null);
    await audit(db, null, "circuit_revoke_go", { reason });
  }
  return { tripped: true, reason, action: "revoke_go" };
}

export function startCircuitBreakerLoop(db: pg.Pool, everyMs = 60_000): void {
  const tick = () => {
    void evaluateCircuitBreaker(db).catch(() => undefined);
  };
  setTimeout(tick, 15_000);
  setInterval(tick, everyMs);
}
