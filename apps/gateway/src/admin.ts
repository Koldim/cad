import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { Redis } from "ioredis";
import {
  EXCHANGE_IDS,
  READINESS_CHECK_IDS,
  RedisChannels,
  RedisKeys,
  type ExchangeId,
  type ReadinessCheckId,
} from "@cad/shared";
import {
  decryptSecret,
  encryptSecret,
  isPlaceholderMasterKey,
  maskSecret,
} from "./crypto.js";
import { audit } from "./db.js";
import { requireAdmin } from "./auth.js";
import { runManualEqualize } from "./equalizeManual.js";
import { summarizeOnlinePct } from "./healthEvents.js";
import {
  applyGoDecision,
  computeReadinessProofs,
  countNeedsAttention,
  listNeedsAttention,
  listSmokeEvidence,
  loadLiveReadiness,
  loadSmokeMaxNotional,
  mergeChecksFromClient,
  saveLiveReadiness,
} from "./readiness.js";
import {
  deleteWithdrawAllowlist,
  listWithdrawAllowlist,
  seedWithdrawAllowlistFromCompleted,
  upsertWithdrawAllowlist,
} from "./withdrawAllowlist.js";

const EXCHANGES: readonly ExchangeId[] = EXCHANGE_IDS;

export async function syncRuntimeConfig(
  db: pg.Pool,
  redis: Redis,
): Promise<Record<string, unknown>> {
  const { rows } = await db.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM app_settings`,
  );
  const cfg: Record<string, string> = {};
  for (const r of rows) {
    cfg[r.key] = JSON.stringify(r.value_json);
  }
  if (Object.keys(cfg).length) {
    await redis.hset(RedisKeys.configRuntime, cfg);
  }
  const parsed: Record<string, unknown> = {};
  for (const r of rows) parsed[r.key] = r.value_json;
  return parsed;
}

export async function registerAdminRoutes(
  app: FastifyInstance,
  db: pg.Pool,
  redis: Redis,
  masterKey: string,
): Promise<void> {
  app.get("/api/admin/settings", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const { rows } = await db.query(
      `SELECT key, value_json, updated_at FROM app_settings ORDER BY key`,
    );
    return { settings: rows };
  });

  app.put<{ Body: { key?: string; value?: unknown } }>(
    "/api/admin/settings",
    async (req, reply) => {
      const user = await requireAdmin(req, reply, db);
      if (!user) return;
      const key = req.body?.key?.trim();
      if (!key) return reply.code(400).send({ error: "key обязателен" });
      const value = req.body?.value;
      await db.query(
        `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, now())
         ON CONFLICT (key) DO UPDATE
           SET value_json = EXCLUDED.value_json,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        [key, JSON.stringify(value), user.id],
      );
      await audit(db, user.id, "settings_update", { key });
      const runtime = await syncRuntimeConfig(db, redis);
      return { ok: true, runtime };
    },
  );

  app.get("/api/admin/credentials", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const { rows } = await db.query<{
      id: string;
      exchange: string;
      label: string;
      api_key_enc: string;
      permissions_json: unknown;
      withdrawal_enabled: boolean;
      created_at: string;
      rotated_at: string | null;
    }>(
      `SELECT id, exchange, label, api_key_enc, permissions_json, withdrawal_enabled, created_at, rotated_at
       FROM exchange_credentials ORDER BY exchange, label`,
    );
    return {
      credentials: rows.map((r) => {
        let keyHint = "****";
        try {
          keyHint = maskSecret(decryptSecret(r.api_key_enc, masterKey));
        } catch {
          keyHint = "****";
        }
        return {
          id: r.id,
          exchange: r.exchange,
          label: r.label,
          api_key_hint: keyHint,
          permissions: r.permissions_json,
          withdrawal_enabled: r.withdrawal_enabled,
          created_at: r.created_at,
          rotated_at: r.rotated_at,
        };
      }),
      checklist: [
        "Права: Spot + Wallet READ (балансы, сети ввода/вывода, история fills) — без trade write",
        "Withdraw / вывод средств: ВЫКЛ (withdrawal_enabled=false)",
        "Один ключ на биржу (label=default) → balance + wallet + outcome workers",
        "Bybit/BingX: без ключа статусы сетей = WITHDRAW_UNKNOWN (не мок)",
        "Не вставляйте ключи во фронтенд и публичные логи",
        "После сохранения ключа workers подхватят на следующем poll (~15–45с)",
      ],
    };
  });

  app.put<{
    Body: {
      exchange?: string;
      label?: string;
      api_key?: string;
      api_secret?: string;
      passphrase?: string;
      withdrawal_enabled?: boolean;
    };
  }>("/api/admin/credentials", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const exchange = (req.body?.exchange ?? "").toLowerCase();
    if (!EXCHANGES.includes(exchange as (typeof EXCHANGES)[number])) {
      return reply.code(400).send({ error: "неизвестная биржа" });
    }
    const apiKey = req.body?.api_key ?? "";
    const apiSecret = req.body?.api_secret ?? "";
    if (!apiKey || !apiSecret) {
      return reply.code(400).send({ error: "api_key и api_secret обязательны" });
    }
    const label = (req.body?.label ?? "default").trim() || "default";
    const withdrawalEnabled = false; // hard default OFF — never enable via this MVP path
    if (req.body?.withdrawal_enabled === true) {
      // Explicitly reject enabling withdraw through product API
      return reply.code(400).send({
        error: "withdrawal_enabled нельзя включить в MVP (безопасность)",
      });
    }
    if (isPlaceholderMasterKey(masterKey)) {
      return reply.code(503).send({
        error:
          "MASTER_KEY всё ещё placeholder — задайте openssl rand -hex 32 в .env и перезапустите gateway/balance-worker перед сохранением реальных ключей",
      });
    }

    if (
      (exchange === "okx" ||
        exchange === "kucoin" ||
        exchange === "blofin") &&
      !(req.body?.passphrase ?? "").trim()
    ) {
      return reply.code(400).send({
        error: `${exchange}: passphrase обязателен`,
      });
    }

    const keyEnc = encryptSecret(apiKey, masterKey);
    const secretEnc = encryptSecret(apiSecret, masterKey);
    const passEnc = req.body?.passphrase
      ? encryptSecret(req.body.passphrase, masterKey)
      : null;

    try {
      await db.query(
        `INSERT INTO exchange_credentials
           (exchange, label, api_key_enc, api_secret_enc, passphrase_enc, permissions_json, withdrawal_enabled, rotated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, now())
         ON CONFLICT (exchange, label) DO UPDATE SET
           api_key_enc = EXCLUDED.api_key_enc,
           api_secret_enc = EXCLUDED.api_secret_enc,
           passphrase_enc = EXCLUDED.passphrase_enc,
           withdrawal_enabled = false,
           rotated_at = now()`,
        [
          exchange,
          label,
          keyEnc,
          secretEnc,
          passEnc,
          JSON.stringify({ spot: true, balance: true, withdraw: false }),
          withdrawalEnabled,
        ],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("exchange_credentials_exchange_check")) {
        return reply.code(500).send({
          error:
            "Биржа не в CHECK БД — примените migrations/019_five_exchange_checks.sql",
        });
      }
      return reply.code(500).send({
        error: `Не удалось сохранить ключ: ${msg.slice(0, 200)}`,
      });
    }

    // Hot-reload: balance-worker picks keys on next poll immediately
    await redis.publish(
      RedisChannels.credentials,
      JSON.stringify({ type: "credentials_rotated", exchange, label }),
    );
    await redis.publish(
      RedisChannels.balancesCmd,
      JSON.stringify({ type: "force_poll", reason: "credentials_rotated" }),
    );
    await audit(db, user.id, "credential_rotate", {
      exchange,
      label,
      withdrawal_enabled: false,
    });

    return {
      ok: true,
      exchange,
      label,
      api_key_hint: maskSecret(apiKey),
      withdrawal_enabled: false,
    };
  });

  app.get<{ Querystring: { limit?: string } }>(
    "/api/admin/audit",
    async (req, reply) => {
      const user = await requireAdmin(req, reply, db);
      if (!user) return;
      const limit = Math.min(
        200,
        Math.max(1, Number(req.query?.limit ?? 50) || 50),
      );
      const { rows } = await db.query<{
        id: string;
        user_id: string | null;
        action: string;
        meta_json: unknown;
        created_at: Date;
        email: string | null;
      }>(
        `SELECT a.id, a.user_id, a.action, a.meta_json, a.created_at, u.email
         FROM audit_log a
         LEFT JOIN users u ON u.id = a.user_id
         ORDER BY a.created_at DESC
         LIMIT $1`,
        [limit],
      );
      return {
        items: rows.map((r) => ({
          id: r.id,
          user_id: r.user_id,
          login: r.email,
          email: r.email,
          action: r.action,
          meta: r.meta_json,
          created_at: new Date(r.created_at).getTime(),
        })),
      };
    },
  );

  app.get("/api/admin/readiness", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const [
      readiness,
      proofs,
      smokeMax,
      needsAttention,
      needsAttentionN,
      smokeEvidence,
    ] = await Promise.all([
      loadLiveReadiness(db),
      computeReadinessProofs(db),
      loadSmokeMaxNotional(db),
      listNeedsAttention(db, 40),
      countNeedsAttention(db),
      listSmokeEvidence(db, 25),
    ]);
    return {
      readiness,
      proofs,
      smoke_max_notional_usdt: smokeMax,
      needs_attention_count: needsAttentionN,
      needs_attention: needsAttention,
      smoke_evidence: smokeEvidence,
      check_ids: [...READINESS_CHECK_IDS],
    };
  });

  app.put<{
    Body: {
      checks?: Partial<
        Record<ReadinessCheckId, { checked?: boolean; note?: string }>
      >;
      go?: boolean;
      revoke_reason?: string;
      smoke_max_notional_usdt?: number;
    };
  }>("/api/admin/readiness", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    let readiness = await loadLiveReadiness(db);
    if (req.body?.checks) {
      readiness = mergeChecksFromClient(readiness, req.body.checks);
    }
    if (typeof req.body?.go === "boolean") {
      const decided = applyGoDecision(
        readiness,
        req.body.go,
        user.id,
        req.body.revoke_reason,
      );
      if (!decided.ok) {
        return reply.code(400).send({ error: decided.message });
      }
      readiness = decided.readiness;
    }
    await saveLiveReadiness(db, readiness, user.id);
    if (
      req.body?.smoke_max_notional_usdt != null &&
      Number.isFinite(req.body.smoke_max_notional_usdt) &&
      req.body.smoke_max_notional_usdt > 0
    ) {
      await db.query(
        `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
         VALUES ('smoke_max_notional_usdt', $1::jsonb, $2, now())
         ON CONFLICT (key) DO UPDATE
           SET value_json = EXCLUDED.value_json,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        [JSON.stringify(req.body.smoke_max_notional_usdt), user.id],
      );
    }
    await audit(db, user.id, "live_readiness_update", {
      go: readiness.go,
      revoke_reason: readiness.revoke_reason,
    });
    await syncRuntimeConfig(db, redis);
    const [proofs, smokeMax, needsAttention, needsAttentionN] =
      await Promise.all([
        computeReadinessProofs(db),
        loadSmokeMaxNotional(db),
        listNeedsAttention(db, 40),
        countNeedsAttention(db),
      ]);
    return {
      ok: true,
      readiness,
      proofs,
      smoke_max_notional_usdt: smokeMax,
      needs_attention_count: needsAttentionN,
      needs_attention: needsAttention,
    };
  });

  /** Manual inventory equalize (shadow by default; live only if flags allow). */
  app.post<{ Body: { execute?: boolean } }>(
    "/api/admin/equalize-now",
    async (req, reply) => {
      const user = await requireAdmin(req, reply, db);
      if (!user) return;
      try {
        const result = await runManualEqualize({
          db,
          redis,
          masterKey,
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

  app.get("/api/admin/health-online", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const windowMs = 24 * 86_400_000;
    return summarizeOnlinePct(db, windowMs);
  });

  app.get("/api/admin/withdraw-allowlist", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    return { items: await listWithdrawAllowlist(db) };
  });

  app.post<{
    Body: {
      source_exchange?: string;
      dest_exchange?: string;
      asset?: string;
      network?: string;
      dest_address?: string;
      note?: string;
      seed_from_completed?: boolean;
    };
  }>("/api/admin/withdraw-allowlist", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    if (req.body?.seed_from_completed) {
      const n = await seedWithdrawAllowlistFromCompleted(db);
      await audit(db, user.id, "withdraw_allowlist_seed", { count: n });
      return { ok: true, seeded: n, items: await listWithdrawAllowlist(db) };
    }
    const source = req.body?.source_exchange?.trim() as ExchangeId | undefined;
    const dest = req.body?.dest_exchange?.trim() as ExchangeId | undefined;
    const asset = (req.body?.asset ?? "").trim().toUpperCase();
    const network = (req.body?.network ?? "").trim();
    const destAddress = (req.body?.dest_address ?? "").trim();
    if (
      !source ||
      !dest ||
      !EXCHANGES.includes(source) ||
      !EXCHANGES.includes(dest) ||
      !asset ||
      !network ||
      !destAddress
    ) {
      return reply.code(400).send({
        error: "invalid_body",
        message:
          "Нужны source_exchange, dest_exchange, asset, network, dest_address",
      });
    }
    const row = await upsertWithdrawAllowlist(db, {
      source,
      dest,
      asset,
      network,
      destAddress,
      note: req.body?.note ?? `by ${user.email}`,
    });
    await audit(db, user.id, "withdraw_allowlist_upsert", {
      id: row.id,
      source,
      dest,
      asset,
      network,
    });
    return { ok: true, item: row };
  });

  app.delete<{ Params: { id: string } }>(
    "/api/admin/withdraw-allowlist/:id",
    async (req, reply) => {
      const user = await requireAdmin(req, reply, db);
      if (!user) return;
      const ok = await deleteWithdrawAllowlist(db, req.params.id);
      if (!ok) {
        return reply.code(404).send({ error: "not_found" });
      }
      await audit(db, user.id, "withdraw_allowlist_delete", {
        id: req.params.id,
      });
      return { ok: true };
    },
  );

  /** Telegram ops status (token never returned raw). */
  app.get("/api/admin/telegram", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const runtime = await syncRuntimeConfig(db, redis);
    const { telegramStatusPublic } = await import("./telegramNotify.js");
    const { pairReadiness } = await import("./telegramPair.js");
    const status = telegramStatusPublic(runtime, masterKey);
    const pair = await pairReadiness(db, redis, masterKey, runtime);
    return { ...status, ...pair };
  });

  /**
   * Save Telegram ops settings.
   * Body: { enabled?, chat_id?, bot_token?, clear_token? }
   * Empty bot_token keeps previous encrypted token.
   */
  app.put<{
    Body: {
      enabled?: boolean;
      chat_id?: string;
      bot_token?: string;
      clear_token?: boolean;
      notify_round_start?: boolean;
      stuck_min?: number;
    };
  }>("/api/admin/telegram", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    if (isPlaceholderMasterKey(masterKey)) {
      return reply.code(400).send({
        error: "master_key_placeholder",
        message: "Задайте MASTER_KEY перед сохранением токена",
      });
    }

    const body = req.body ?? {};
    const upsert = async (key: string, value: unknown) => {
      await db.query(
        `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, now())
         ON CONFLICT (key) DO UPDATE
           SET value_json = EXCLUDED.value_json,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        [key, JSON.stringify(value), user.id],
      );
    };

    const {
      TG_SETTING_ENABLED,
      TG_SETTING_CHAT,
      TG_SETTING_TOKEN_ENC,
      TG_SETTING_NOTIFY_START,
      TG_SETTING_STUCK_MIN,
      telegramStuckMin,
    } = await import("./telegramNotify.js");
    const { encryptSecret } = await import("./crypto.js");

    if (typeof body.enabled === "boolean") {
      await upsert(TG_SETTING_ENABLED, body.enabled);
    }
    if (typeof body.chat_id === "string") {
      await upsert(TG_SETTING_CHAT, body.chat_id.trim());
    }
    if (typeof body.notify_round_start === "boolean") {
      await upsert(TG_SETTING_NOTIFY_START, body.notify_round_start);
    }
    if (typeof body.stuck_min === "number" && Number.isFinite(body.stuck_min)) {
      await upsert(
        TG_SETTING_STUCK_MIN,
        telegramStuckMin(
          new Map([[TG_SETTING_STUCK_MIN, body.stuck_min]]),
        ),
      );
    }
    if (body.clear_token === true) {
      await upsert(TG_SETTING_TOKEN_ENC, "");
    } else if (typeof body.bot_token === "string" && body.bot_token.trim()) {
      await upsert(
        TG_SETTING_TOKEN_ENC,
        encryptSecret(body.bot_token.trim(), masterKey),
      );
    }

    await audit(db, user.id, "telegram_settings_update", {
      enabled: body.enabled ?? null,
      chat_set: typeof body.chat_id === "string",
      notify_round_start: body.notify_round_start ?? null,
      stuck_min: body.stuck_min ?? null,
      token_rotated:
        (typeof body.bot_token === "string" && !!body.bot_token.trim()) ||
        body.clear_token === true,
    });
    const runtime = await syncRuntimeConfig(db, redis);
    const { telegramStatusPublic } = await import("./telegramNotify.js");
    return { ok: true, ...telegramStatusPublic(runtime, masterKey) };
  });

  /** Start chat pairing — returns one-time code to send to the bot. */
  app.post("/api/admin/telegram/pair", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    try {
      const { startTelegramPair } = await import("./telegramPair.js");
      const result = await startTelegramPair({
        db,
        redis,
        masterKey,
        userId: user.id,
      });
      await audit(db, user.id, "telegram_pair_start", {
        code_suffix: result.code.slice(-4),
        expires_at: result.expires_at,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(400).send({ error: "pair_start_failed", message: msg });
    }
  });

  /** Poll pairing status (UI polls while code is active). */
  app.get("/api/admin/telegram/pair", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const { getPairStatus } = await import("./telegramPair.js");
    const { pollTelegramInbound } = await import("./telegramInbound.js");
    // Eager poll (shared inbound offset) so UI doesn't wait only on loop
    await pollTelegramInbound({
      db,
      redis,
      masterKey,
      syncRuntime: () => syncRuntimeConfig(db, redis),
    });
    const pair = await getPairStatus(redis);
    if (pair.linked_chat_id) {
      const runtime = await syncRuntimeConfig(db, redis);
      const { telegramStatusPublic } = await import("./telegramNotify.js");
      return {
        ...pair,
        linked: true,
        chat_id: pair.linked_chat_id,
        status: telegramStatusPublic(runtime, masterKey),
      };
    }
    return { ...pair, linked: false };
  });

  app.delete("/api/admin/telegram/pair", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const { cancelTelegramPair } = await import("./telegramPair.js");
    await cancelTelegramPair(redis);
    await audit(db, user.id, "telegram_pair_cancel", {});
    return { ok: true };
  });

  /** Short ping that bot can send. */
  app.post("/api/admin/telegram-test", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const { sendTelegramTest } = await import("./telegramOps.js");
    const result = await sendTelegramTest(redis, masterKey);
    await audit(db, user.id, "telegram_test", {
      ok: result.ok,
      enabled: result.enabled,
      source: result.source,
    });
    if (!result.ok) {
      return reply.code(result.enabled ? 502 : 400).send(result);
    }
    return result;
  });

  /**
   * «Проверка» — self-diag snapshot → Telegram now.
   */
  app.post("/api/admin/telegram-check", async (req, reply) => {
    const user = await requireAdmin(req, reply, db);
    if (!user) return;
    const { sendTelegramStateCheck } = await import("./telegramOps.js");
    const result = await sendTelegramStateCheck({ db, redis, masterKey });
    await audit(db, user.id, "telegram_check", {
      ok: result.ok,
      enabled: result.enabled,
      source: result.source,
    });
    if (!result.ok) {
      return reply.code(result.enabled ? 502 : 400).send(result);
    }
    return {
      ok: true,
      source: result.source,
      snapshot: result.snapshot,
    };
  });
}
