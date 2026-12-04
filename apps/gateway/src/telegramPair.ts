/**
 * One-time Telegram chat pairing: admin gets a code → user sends it to the bot
 * → we capture chat_id via getUpdates (no public webhook required).
 */
import type { Redis } from "ioredis";
import type pg from "pg";
import { opsLog } from "./opsLog.js";
import {
  resolveTelegramConfig,
  TG_SETTING_TOKEN_ENC,
} from "./telegramNotify.js";
import { decryptSecret } from "./crypto.js";
import { formatPairInstructionRu } from "./telegramMessages.js";

const PAIR_KEY = "telegram:pair";
const PAIR_TTL_SEC = 10 * 60;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type PairState = {
  code: string;
  exp: number;
  user_id: string;
  offset: number;
  linked_chat_id?: string;
  linked_at?: number;
};

function genCode(): string {
  let body = "";
  for (let i = 0; i < 6; i++) {
    body += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]!;
  }
  return `MIDAS-${body}`;
}

function normalizeText(t: string): string {
  return t.trim().replace(/\s+/g, " ");
}

/** Extract pairing code from user message. */
export function extractPairCode(text: string): string | null {
  const t = normalizeText(text);
  const start = /^\/start(?:@\w+)?(?:\s+(.+))?$/i.exec(t);
  if (start) {
    const arg = (start[1] ?? "").trim();
    if (/^MIDAS-[A-Z0-9]{6}$/i.test(arg)) return arg.toUpperCase();
    if (/^[A-Z0-9]{6}$/i.test(arg)) return `MIDAS-${arg.toUpperCase()}`;
  }
  if (/^MIDAS-[A-Z0-9]{6}$/i.test(t)) return t.toUpperCase();
  if (/^[A-Z0-9]{6}$/i.test(t)) return `MIDAS-${t.toUpperCase()}`;
  // bare "привязка MIDAS-XXXXXX"
  const m = /\b(MIDAS-[A-Z0-9]{6})\b/i.exec(t);
  return m?.[1] ? m[1].toUpperCase() : null;
}

async function readPair(redis: Redis): Promise<PairState | null> {
  const raw = await redis.get(PAIR_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PairState;
  } catch {
    return null;
  }
}

async function writePair(redis: Redis, state: PairState): Promise<void> {
  const ttl = Math.max(5, Math.ceil((state.exp - Date.now()) / 1000));
  await redis.set(PAIR_KEY, JSON.stringify(state), "EX", ttl);
}

async function tokenFromSettings(
  db: pg.Pool,
  masterKey: string,
): Promise<string | null> {
  const { rows } = await db.query<{ value_json: unknown }>(
    `SELECT value_json FROM app_settings WHERE key = $1`,
    [TG_SETTING_TOKEN_ENC],
  );
  const enc = rows[0]?.value_json;
  const encS =
    typeof enc === "string"
      ? enc.replace(/^"|"$/g, "")
      : enc != null
        ? String(enc)
        : "";
  if (!encS) {
    const env = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
    return env || null;
  }
  try {
    return decryptSecret(encS, masterKey);
  } catch {
    return null;
  }
}

async function tgApi(
  token: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const json = (await res.json()) as {
    ok?: boolean;
    description?: string;
    result?: unknown;
  };
  if (!json.ok) {
    throw new Error(json.description ?? `telegram ${method} failed`);
  }
  return json.result;
}

export async function getPairStatus(redis: Redis): Promise<{
  active: boolean;
  code: string | null;
  expires_at: number | null;
  seconds_left: number;
  linked_chat_id: string | null;
}> {
  const p = await readPair(redis);
  if (!p) {
    return {
      active: false,
      code: null,
      expires_at: null,
      seconds_left: 0,
      linked_chat_id: null,
    };
  }
  if (p.linked_chat_id) {
    return {
      active: false,
      code: p.code,
      expires_at: p.exp,
      seconds_left: 0,
      linked_chat_id: String(p.linked_chat_id),
    };
  }
  const left = Math.max(0, Math.ceil((p.exp - Date.now()) / 1000));
  if (left <= 0) {
    await redis.del(PAIR_KEY);
    return {
      active: false,
      code: null,
      expires_at: null,
      seconds_left: 0,
      linked_chat_id: null,
    };
  }
  return {
    active: true,
    code: p.code,
    expires_at: p.exp,
    seconds_left: left,
    linked_chat_id: null,
  };
}

export async function startTelegramPair(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  userId: string;
}): Promise<{
  ok: true;
  code: string;
  expires_at: number;
  seconds_left: number;
  instruction: string;
}> {
  const token = await tokenFromSettings(params.db, params.masterKey);
  if (!token) {
    throw new Error("Сначала сохраните Bot token в Админке");
  }

  // getUpdates conflicts with webhook — clear if any
  try {
    await tgApi(token, "deleteWebhook", { drop_pending_updates: true });
  } catch (err) {
    opsLog({
      level: "warn",
      scope: "telegram",
      message: "deleteWebhook failed",
      err,
    });
  }

  const code = genCode();
  const exp = Date.now() + PAIR_TTL_SEC * 1000;
  const state: PairState = {
    code,
    exp,
    user_id: params.userId,
    offset: 0,
  };
  await writePair(params.redis, state);

  return {
    ok: true,
    code,
    expires_at: exp,
    seconds_left: PAIR_TTL_SEC,
    instruction: formatPairInstructionRu(code),
  };
}

export async function cancelTelegramPair(redis: Redis): Promise<void> {
  await redis.del(PAIR_KEY);
}

/**
 * Pairing is handled exclusively by telegramInbound (shared offset + lock).
 * This wrapper never calls getUpdates itself — avoids Telegram Conflict.
 */
export async function pollTelegramPair(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  syncRuntime: () => Promise<unknown>;
}): Promise<{ linked: boolean; chat_id?: string }> {
  const state = await readPair(params.redis);
  if (!state || state.linked_chat_id) {
    return { linked: !!state?.linked_chat_id, chat_id: state?.linked_chat_id };
  }
  if (Date.now() > state.exp) {
    await params.redis.del(PAIR_KEY);
    return { linked: false };
  }

  const { pollTelegramInbound } = await import("./telegramInbound.js");
  await pollTelegramInbound(params);

  const after = await readPair(params.redis);
  return {
    linked: !!after?.linked_chat_id,
    chat_id: after?.linked_chat_id,
  };
}

/** Background poller while a pair code is active. */
export function startTelegramPairLoop(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  syncRuntime: () => Promise<unknown>;
}): void {
  const tick = async () => {
    try {
      const st = await getPairStatus(params.redis);
      if (!st.active) return;
      await pollTelegramPair(params);
    } catch (err) {
      opsLog({
        level: "warn",
        scope: "telegram",
        message: "pair poll failed",
        err,
      });
    }
  };
  setInterval(() => {
    void tick();
  }, 2500);
  setTimeout(() => {
    void tick();
  }, 3000);
}

/** Status helper for admin GET — includes whether token exists for pairing. */
export async function pairReadiness(
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
  settings: Map<string, unknown> | Record<string, unknown>,
): Promise<{
  token_ready: boolean;
  pair: Awaited<ReturnType<typeof getPairStatus>>;
  cfg_ready: boolean;
}> {
  const token = await tokenFromSettings(db, masterKey);
  const cfg = resolveTelegramConfig(settings, masterKey);
  return {
    token_ready: !!token,
    pair: await getPairStatus(redis),
    cfg_ready: cfg.enabled,
  };
}
