/**
 * Autopilot skip-log (Redis stream) + session-summary aggregates.
 */
import type { Redis } from "ioredis";
import type pg from "pg";

export const SKIP_STREAM = "autopilot:skip_log";
export const LAST_EVENT_KEY = "autopilot:last_event";

export type SkipReasonCode =
  | "aes"
  | "proven"
  | "cooldown"
  | "cash"
  | "thin"
  | "duplicate"
  | "capacity"
  | "veto_expired";

export type SkipLogEntry = {
  ts: number;
  spread_id: string;
  symbol: string;
  reason: SkipReasonCode;
  aes: number;
  net_pct: number;
  amount: number;
};

const SKIP_THROTTLE_MS = 45_000;
const skipThrottle = new Map<string, number>();

export function classifySkipReason(
  reasons: string[],
  flags?: {
    duplicate?: boolean;
    cash?: boolean;
    capacity?: boolean;
    vetoExpired?: boolean;
    thin?: boolean;
  },
): SkipReasonCode {
  if (flags?.vetoExpired) return "veto_expired";
  if (flags?.capacity) return "capacity";
  if (flags?.duplicate) return "duplicate";
  if (flags?.cash) return "cash";
  if (flags?.thin) return "thin";
  const joined = reasons.join(" · ").toLowerCase();
  if (
    joined.includes("whitelist") ||
    joined.includes("proven") ||
    joined.includes("не подтвержд")
  ) {
    return "proven";
  }
  if (joined.includes("cooldown") || joined.includes("route_cooldown")) {
    return "cooldown";
  }
  if (
    joined.includes("cash") ||
    joined.includes("budget") ||
    joined.includes("headroom") ||
    joined.includes("insufficient")
  ) {
    return "cash";
  }
  if (joined.includes("thin") || joined.includes("тонк")) return "thin";
  if (joined.includes("дубл") || joined.includes("duplicate")) return "duplicate";
  return "aes";
}

export function formatLastEvent(entry: {
  reason: SkipReasonCode;
  symbol: string;
  aes: number;
}): string {
  const asset = entry.symbol.split("/")[0] ?? entry.symbol;
  if (entry.reason === "aes") {
    return `skip · ${asset} · AES ${Math.round(entry.aes)}`;
  }
  return `skip · ${asset} · ${entry.reason}`;
}

export async function setLastEvent(
  redis: Redis,
  text: string,
): Promise<void> {
  await redis.set(LAST_EVENT_KEY, text, "EX", 86_400);
}

export async function getLastEvent(redis: Redis): Promise<string | null> {
  return redis.get(LAST_EVENT_KEY);
}

/** Throttled XADD — one row per spread_id per SKIP_THROTTLE_MS. */
export async function appendSkipLog(
  redis: Redis,
  entry: SkipLogEntry,
): Promise<boolean> {
  const now = Date.now();
  const prev = skipThrottle.get(entry.spread_id) ?? 0;
  if (now - prev < SKIP_THROTTLE_MS) return false;
  skipThrottle.set(entry.spread_id, now);
  if (skipThrottle.size > 400) {
    for (const [id, at] of skipThrottle) {
      if (now - at > SKIP_THROTTLE_MS * 4) skipThrottle.delete(id);
    }
  }
  await redis.xadd(
    SKIP_STREAM,
    "MAXLEN",
    "~",
    "5000",
    "*",
    "ts",
    String(entry.ts),
    "spread_id",
    entry.spread_id,
    "symbol",
    entry.symbol,
    "reason",
    entry.reason,
    "aes",
    String(entry.aes),
    "net_pct",
    String(entry.net_pct),
    "amount",
    String(entry.amount),
  );
  const text = formatLastEvent(entry);
  await setLastEvent(redis, text);
  return true;
}

export async function aggregateSkipLog(
  redis: Redis,
  sinceMs: number,
): Promise<{
  skip_by_reason: Partial<Record<SkipReasonCode, number>>;
  skip_top: string;
  n: number;
}> {
  const skip_by_reason: Partial<Record<SkipReasonCode, number>> = {};
  let n = 0;
  // Approximate: read last 800; filter by ts client-side
  const rows = await redis.xrevrange(SKIP_STREAM, "+", "-", "COUNT", 800);
  for (const [, fields] of rows) {
    const map = fieldMap(fields);
    const ts = Number(map.ts);
    if (!Number.isFinite(ts) || ts < sinceMs) continue;
    const reason = (map.reason ?? "aes") as SkipReasonCode;
    skip_by_reason[reason] = (skip_by_reason[reason] ?? 0) + 1;
    n += 1;
  }
  const ranked = Object.entries(skip_by_reason).sort(
    (a, b) => (b[1] ?? 0) - (a[1] ?? 0),
  );
  const top = ranked[0];
  return {
    skip_by_reason,
    skip_top: top ? `${top[0]} ×${top[1]}` : "—",
    n,
  };
}

function fieldMap(fields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out[fields[i]!] = fields[i + 1]!;
  }
  return out;
}

/** Completes with positive pnl in lookback — for Earn recommendation. */
export async function countPositiveCompletes(
  db: pg.Pool,
  sinceMs: number,
): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n
     FROM executed_trades
     WHERE mode = 'live'
       AND kind = 'guided'
       AND status = 'completed'
       AND ended_at >= to_timestamp($1 / 1000.0)
       AND COALESCE(realized_pnl_usdt, 0) > 0`,
    [sinceMs],
  );
  return Number(rows[0]?.n) || 0;
}

/** All guided completes in lookback (any pnl). */
export async function countCompletes(
  db: pg.Pool,
  sinceMs: number,
): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n
     FROM executed_trades
     WHERE mode = 'live'
       AND kind = 'guided'
       AND status = 'completed'
       AND ended_at >= to_timestamp($1 / 1000.0)`,
    [sinceMs],
  );
  return Number(rows[0]?.n) || 0;
}

/** Sum realized pnl for guided completes in lookback. */
export async function sumRealizedPnl(
  db: pg.Pool,
  sinceMs: number,
): Promise<number | null> {
  const { rows } = await db.query<{ s: string | null }>(
    `SELECT SUM(COALESCE(realized_pnl_usdt, 0))::text AS s
     FROM executed_trades
     WHERE mode = 'live'
       AND kind = 'guided'
       AND status = 'completed'
       AND ended_at >= to_timestamp($1 / 1000.0)`,
    [sinceMs],
  );
  const n = Number(rows[0]?.s);
  return Number.isFinite(n) ? n : null;
}
