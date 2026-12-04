/**
 * MIDAS 2.0 Halt — separate from guided/v0.9 autopilot halt.
 * Redis key midas2:halt; setting midas2_halt mirrors for ops.
 */
import type { Redis } from "ioredis";
import type pg from "pg";

export const MIDAS2_HALT_KEY = "midas2:halt";

export type Midas2HaltInfo = {
  halted: boolean;
  reason: string | null;
  at: number | null;
};

type HaltPayload = { reason: string; at: number };

export async function getMidas2Halt(redis: Redis): Promise<Midas2HaltInfo> {
  const raw = await redis.get(MIDAS2_HALT_KEY);
  if (!raw) return { halted: false, reason: null, at: null };
  try {
    const j = JSON.parse(raw) as HaltPayload;
    if (!j?.at) return { halted: false, reason: null, at: null };
    return { halted: true, reason: j.reason ?? "halt", at: j.at };
  } catch {
    return { halted: true, reason: "halt", at: Date.now() };
  }
}

export async function enterMidas2Halt(
  redis: Redis,
  reason: string,
): Promise<Midas2HaltInfo> {
  const payload: HaltPayload = {
    reason: reason.slice(0, 240),
    at: Date.now(),
  };
  await redis.set(MIDAS2_HALT_KEY, JSON.stringify(payload));
  return { halted: true, reason: payload.reason, at: payload.at };
}

export async function clearMidas2Halt(redis: Redis): Promise<Midas2HaltInfo> {
  await redis.del(MIDAS2_HALT_KEY);
  return { halted: false, reason: null, at: null };
}

/** Persist midas2_halt setting alongside Redis (admin mirror). */
export async function setMidas2HaltSetting(
  db: pg.Pool,
  halted: boolean,
  userId: string,
): Promise<void> {
  await db.query(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE SET
       value_json = EXCLUDED.value_json,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    ["midas2_halt", JSON.stringify(halted), userId],
  );
}
