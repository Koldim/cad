/**
 * Inbound Telegram commands (T2): /status, /help + pairing code handling.
 * Single getUpdates poller (shared offset) — no webhook required.
 */
import type { Redis } from "ioredis";
import type pg from "pg";
import { opsLog } from "./opsLog.js";
import { runSelfDiag } from "./selfDiag.js";
import {
  formatDigestRu,
  formatPairOkRu,
  PUBLIC_APP_URL,
} from "./telegramMessages.js";
import {
  loadSettingsFromRedis,
  resolveTelegramConfig,
  resolveTelegramConfigRedis,
  telegramSend,
  TG_SETTING_CHAT,
  TG_SETTING_ENABLED,
  TG_SETTING_TOKEN_ENC,
} from "./telegramNotify.js";
import { decryptSecret } from "./crypto.js";
import {
  extractPairCode,
  getPairStatus,
  type PairState,
} from "./telegramPair.js";

const OFFSET_KEY = "telegram:updates_offset";
const PAIR_KEY = "telegram:pair";
/** Cross-caller / multi-tick lock — Telegram allows only one getUpdates at a time. */
const POLL_LOCK_KEY = "telegram:getupdates_lock";
const POLL_LOCK_TTL_MS = 8_000;
const CONFLICT_LOG_KEY = "telegram:conflict_log";
const CONFLICT_LOG_TTL_SEC = 60;
const CMD_COOLDOWN_SEC = 30;

/** In-process single-flight — interval + admin pair poll share one promise. */
let pollInFlight: Promise<void> | null = null;
let lastConflictLogAt = 0;

type TgUpdate = {
  update_id: number;
  message?: {
    text?: string;
    chat?: { id: number };
  };
};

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
  if (!json.ok) throw new Error(json.description ?? `${method} failed`);
  return json.result;
}

async function upsertSetting(
  db: pg.Pool,
  userId: string,
  key: string,
  value: unknown,
): Promise<void> {
  await db.query(
    `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
    [key, JSON.stringify(value), userId],
  );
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

function cmdName(text: string): string {
  const first = text.trim().split(/\s+/)[0] ?? "";
  return first.toLowerCase().replace(/@\w+$/i, "");
}

function helpRu(): string {
  return [
    "🤖 CAD / MIDAS — команды",
    "",
    "/status — текущее состояние системы (как «Проверка»)",
    "/help — эта справка",
    "",
    "Оповещения (Halt, круги, биржи, whitelist) приходят сами.",
    `Пульт: ${PUBLIC_APP_URL}`,
  ].join("\n");
}

async function onceCmd(
  redis: Redis,
  chatId: string,
  cmd: string,
): Promise<boolean> {
  const r = await redis.set(
    `notify:dedupe:cmd:${chatId}:${cmd}`,
    "1",
    "EX",
    CMD_COOLDOWN_SEC,
    "NX",
  );
  return r === "OK";
}

async function logConflictOnce(
  redis: Redis,
  err: unknown,
): Promise<void> {
  const now = Date.now();
  if (now - lastConflictLogAt < CONFLICT_LOG_TTL_SEC * 1000) return;
  const ok = await redis.set(
    CONFLICT_LOG_KEY,
    "1",
    "EX",
    CONFLICT_LOG_TTL_SEC,
    "NX",
  );
  if (ok !== "OK" && now - lastConflictLogAt < CONFLICT_LOG_TTL_SEC * 1000) {
    return;
  }
  lastConflictLogAt = now;
  opsLog({
    level: "warn",
    scope: "telegram",
    message:
      "inbound getUpdates conflict (another poller) — suppressed 60s",
    err,
  });
}

async function pollTelegramInboundUnlocked(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  syncRuntime: () => Promise<unknown>;
}): Promise<void> {
  const token = await tokenFromSettings(params.db, params.masterKey);
  if (!token) return;

  const offsetRaw = await params.redis.get(OFFSET_KEY);
  const offset = Number(offsetRaw) || 0;

  let updates: TgUpdate[] = [];
  try {
    updates = (await tgApi(token, "getUpdates", {
      offset: offset || undefined,
      timeout: 0,
      allowed_updates: ["message"],
    })) as TgUpdate[];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/conflict/i.test(msg)) {
      await logConflictOnce(params.redis, err);
    } else {
      opsLog({
        level: "warn",
        scope: "telegram",
        message: "inbound getUpdates failed",
        err,
      });
    }
    return;
  }

  if (!updates.length) return;

  let nextOffset = offset;
  const pair = await readPair(params.redis);
  const pairActive =
    !!pair &&
    !pair.linked_chat_id &&
    Date.now() < pair.exp;

  const cfg = await resolveTelegramConfigRedis(
    params.redis,
    params.masterKey,
  );
  const allow = new Set(cfg.chatIds.map(String));

  for (const u of updates) {
    nextOffset = Math.max(nextOffset, u.update_id + 1);
    const text = u.message?.text;
    const chatIdNum = u.message?.chat?.id;
    if (!text || chatIdNum == null) continue;
    const chatId = String(chatIdNum);

    // 1) Pairing (any chat that knows the code)
    if (pairActive && pair) {
      const got = extractPairCode(text);
      if (got && got === pair.code) {
        await upsertSetting(params.db, pair.user_id, TG_SETTING_CHAT, chatId);
        await upsertSetting(params.db, pair.user_id, TG_SETTING_ENABLED, true);
        await params.syncRuntime();
        const linked: PairState = {
          ...pair,
          linked_chat_id: chatId,
          linked_at: Date.now(),
        };
        await params.redis.set(PAIR_KEY, JSON.stringify(linked), "EX", 120);
        try {
          await tgApi(token, "sendMessage", {
            chat_id: chatIdNum,
            text: formatPairOkRu(chatId),
            disable_web_page_preview: true,
          });
        } catch {
          /* ignore */
        }
        opsLog({
          scope: "telegram",
          message: "chat paired (inbound)",
          meta: { chat_id: chatId },
        });
        allow.add(chatId);
        continue;
      }
    }

    // 2) Commands — only allowlisted chats
    if (!allow.has(chatId)) continue;

    const cmd = cmdName(text);
    if (cmd === "/status" || cmd === "/check") {
      if (!(await onceCmd(params.redis, chatId, "status"))) {
        continue;
      }
      try {
        const settings =
          (await loadSettingsFromRedis(params.redis)) ??
          new Map<string, unknown>();
        // Prefer DB settings for diag
        const { rows } = await params.db.query<{
          key: string;
          value_json: unknown;
        }>(`SELECT key, value_json FROM app_settings`);
        const map = new Map<string, unknown>();
        for (const r of rows) map.set(r.key, r.value_json);
        const snap = await runSelfDiag({
          db: params.db,
          redis: params.redis,
          settings: map.size ? map : settings,
        });
        const ymd = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Bangkok",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date());
        await telegramSend(
          formatDigestRu(snap, { kind: "check", ymd }),
          resolveTelegramConfig(map.size ? map : settings, params.masterKey),
        );
      } catch (err) {
        opsLog({
          level: "warn",
          scope: "telegram",
          message: "/status failed",
          err,
        });
      }
      continue;
    }

    if (cmd === "/help" || cmd === "/start") {
      // /start without pair code → help
      if (cmd === "/start" && extractPairCode(text)) continue;
      if (!(await onceCmd(params.redis, chatId, "help"))) continue;
      try {
        await tgApi(token, "sendMessage", {
          chat_id: chatIdNum,
          text: helpRu(),
          disable_web_page_preview: true,
        });
      } catch {
        /* ignore */
      }
    }
  }

  await params.redis.set(OFFSET_KEY, String(nextOffset));
}

/**
 * Single getUpdates entrypoint. Coalesces overlapping interval ticks and
 * admin pair polls so Telegram never sees concurrent long-polls (Conflict).
 */
export async function pollTelegramInbound(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  syncRuntime: () => Promise<unknown>;
}): Promise<void> {
  if (pollInFlight) return pollInFlight;

  pollInFlight = (async () => {
    const got = await params.redis.set(
      POLL_LOCK_KEY,
      `${process.pid}:${Date.now()}`,
      "PX",
      POLL_LOCK_TTL_MS,
      "NX",
    );
    if (got !== "OK") return;
    try {
      await pollTelegramInboundUnlocked(params);
    } finally {
      try {
        await params.redis.del(POLL_LOCK_KEY);
      } catch {
        /* TTL fallback */
      }
    }
  })().finally(() => {
    pollInFlight = null;
  });

  return pollInFlight;
}

let started = false;
let webhookCleared = false;

export function startTelegramInboundLoop(params: {
  db: pg.Pool;
  redis: Redis;
  masterKey: string;
  syncRuntime: () => Promise<unknown>;
}): void {
  if (started) return;
  started = true;

  const tick = async () => {
    try {
      const token = await tokenFromSettings(params.db, params.masterKey);
      if (!token) return;
      if (!webhookCleared) {
        try {
          await tgApi(token, "deleteWebhook", { drop_pending_updates: false });
          webhookCleared = true;
        } catch {
          /* ignore */
        }
      }
      const st = await getPairStatus(params.redis);
      const cfg = await resolveTelegramConfigRedis(
        params.redis,
        params.masterKey,
      );
      // Poll while pairing OR ops enabled (token already resolved above)
      if (!st.active && !cfg.enabled) return;
      await pollTelegramInbound(params);
    } catch (err) {
      opsLog({
        level: "warn",
        scope: "telegram",
        message: "inbound tick failed",
        err,
      });
    }
  };

  setInterval(() => {
    void tick();
  }, 2500);
  setTimeout(() => {
    void tick();
  }, 4000);
}
