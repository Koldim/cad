/**
 * Outbound Telegram Bot API (ops alerts). No inbound commands in T0.
 * Prefer Admin UI settings (encrypted token); env vars remain fallback.
 */
import { RedisKeys } from "@cad/shared";
import type { Redis } from "ioredis";
import { decryptSecret, maskSecret } from "./crypto.js";
import { opsLog } from "./opsLog.js";

export const TG_SETTING_ENABLED = "telegram_ops_enabled";
export const TG_SETTING_CHAT = "telegram_chat_id";
export const TG_SETTING_TOKEN_ENC = "telegram_bot_token_enc";
/** T2: notify when a round auto-starts (default off). */
export const TG_SETTING_NOTIFY_START = "telegram_notify_round_start";
/** T2: stuck process age threshold in minutes (default 45). */
export const TG_SETTING_STUCK_MIN = "telegram_stuck_min";

export type TelegramConfig = {
  enabled: boolean;
  token: string;
  chatIds: string[];
  source: "db" | "env" | "off";
};

function asBool(v: unknown, d = false): boolean {
  if (v === true || v === false) return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return d;
}

function asString(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v.replace(/^"|"$/g, "").trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function splitChats(raw: string): string[] {
  return raw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Env-only config (bootstrap / override). */
export function loadTelegramConfigFromEnv(): TelegramConfig {
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const rawChat =
    process.env.TELEGRAM_CHAT_IDS?.trim() ||
    process.env.TELEGRAM_CHAT_ID?.trim() ||
    "";
  const chatIds = splitChats(rawChat);
  const flag = (process.env.TELEGRAM_ENABLED ?? "true").toLowerCase();
  const envOn = flag !== "false" && flag !== "0";
  const enabled = envOn && !!token && chatIds.length > 0;
  return {
    enabled,
    token,
    chatIds,
    source: enabled ? "env" : "off",
  };
}

/** @deprecated use resolveTelegramConfig — sync env snapshot for quick checks */
export function loadTelegramConfig(): TelegramConfig {
  return loadTelegramConfigFromEnv();
}

function settingsGet(
  settings: Map<string, unknown> | Record<string, unknown>,
  key: string,
): unknown {
  if (settings instanceof Map) return settings.get(key);
  return settings[key];
}

/**
 * Resolve Telegram config: Admin DB settings first, then env fallback.
 * Token in DB is AES-GCM (`telegram_bot_token_enc`).
 */
export function resolveTelegramConfig(
  settings: Map<string, unknown> | Record<string, unknown>,
  masterKey: string,
): TelegramConfig {
  const env = loadTelegramConfigFromEnv();
  const enabledFlag = asBool(settingsGet(settings, TG_SETTING_ENABLED), false);
  const chatRaw = asString(settingsGet(settings, TG_SETTING_CHAT));
  const chatIds = splitChats(chatRaw);
  const enc = asString(settingsGet(settings, TG_SETTING_TOKEN_ENC));

  let token = "";
  if (enc && masterKey && !masterKey.startsWith("change-me")) {
    try {
      token = decryptSecret(enc, masterKey);
    } catch {
      opsLog({
        level: "warn",
        scope: "telegram",
        message: "token decrypt failed",
      });
    }
  }

  if (enabledFlag && token && chatIds.length > 0) {
    return { enabled: true, token, chatIds, source: "db" };
  }

  // Partial DB (enabled but missing token) — do not silently use env unless
  // DB has never been configured (no enabled key / no chat).
  const dbTouched =
    settingsGet(settings, TG_SETTING_ENABLED) != null ||
    chatRaw.length > 0 ||
    enc.length > 0;
  if (dbTouched) {
    return { enabled: false, token: "", chatIds, source: "off" };
  }

  return env;
}

/** Load settings map from Redis runtime mirror (written by syncRuntimeConfig). */
export async function loadSettingsFromRedis(
  redis: Redis,
): Promise<Map<string, unknown>> {
  const hash = await redis.hgetall(RedisKeys.configRuntime);
  const m = new Map<string, unknown>();
  for (const [k, raw] of Object.entries(hash)) {
    try {
      m.set(k, JSON.parse(raw) as unknown);
    } catch {
      m.set(k, raw);
    }
  }
  return m;
}

export async function resolveTelegramConfigRedis(
  redis: Redis,
  masterKey = process.env.MASTER_KEY ?? "",
): Promise<TelegramConfig> {
  try {
    const settings = await loadSettingsFromRedis(redis);
    return resolveTelegramConfig(settings, masterKey);
  } catch {
    return loadTelegramConfigFromEnv();
  }
}

export function telegramNotifyStartEnabled(
  settings: Map<string, unknown> | Record<string, unknown>,
): boolean {
  return asBool(settingsGet(settings, TG_SETTING_NOTIFY_START), false);
}

/** Stuck threshold minutes; clamp 10–180, default 45. */
export function telegramStuckMin(
  settings: Map<string, unknown> | Record<string, unknown>,
): number {
  const raw = settingsGet(settings, TG_SETTING_STUCK_MIN);
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return 45;
  return Math.min(180, Math.max(10, Math.floor(n)));
}

export function telegramStatusPublic(
  settings: Map<string, unknown> | Record<string, unknown>,
  masterKey: string,
): {
  enabled: boolean;
  chat_id: string;
  token_set: boolean;
  token_hint: string;
  ready: boolean;
  source: TelegramConfig["source"];
  notify_round_start: boolean;
  stuck_min: number;
} {
  const cfg = resolveTelegramConfig(settings, masterKey);
  const chat_id = asString(settingsGet(settings, TG_SETTING_CHAT));
  const enc = asString(settingsGet(settings, TG_SETTING_TOKEN_ENC));
  let token_hint = "";
  if (enc && masterKey && !masterKey.startsWith("change-me")) {
    try {
      token_hint = maskSecret(decryptSecret(enc, masterKey));
    } catch {
      token_hint = "(encrypted)";
    }
  } else if (cfg.source === "env" && cfg.token) {
    token_hint = maskSecret(cfg.token) + " · env";
  }
  return {
    enabled: asBool(settingsGet(settings, TG_SETTING_ENABLED), cfg.source === "env"),
    chat_id: chat_id || cfg.chatIds[0] || "",
    token_set: !!enc || (cfg.source === "env" && !!cfg.token),
    token_hint,
    ready: cfg.enabled,
    source: cfg.source,
    notify_round_start: telegramNotifyStartEnabled(settings),
    stuck_min: telegramStuckMin(settings),
  };
}

/** Send plain text to all allowlisted chats. Returns true if ≥1 ok. */
export async function telegramSend(
  text: string,
  cfg?: TelegramConfig,
): Promise<boolean> {
  const c = cfg ?? loadTelegramConfigFromEnv();
  if (!c.enabled) return false;
  const body = text.slice(0, 3900);
  let okN = 0;
  for (const chatId of c.chatIds) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${c.token}/sendMessage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: body,
            disable_web_page_preview: true,
          }),
        },
      );
      if (!res.ok) {
        const errText = (await res.text()).slice(0, 200);
        opsLog({
          level: "warn",
          scope: "telegram",
          message: `send failed ${res.status}`,
          meta: { chatId, errText },
        });
        continue;
      }
      okN += 1;
    } catch (err) {
      opsLog({
        level: "warn",
        scope: "telegram",
        message: "send error",
        err,
        meta: { chatId },
      });
    }
  }
  return okN > 0;
}
