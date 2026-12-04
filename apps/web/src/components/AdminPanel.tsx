import { useEffect, useState } from "react";
import {
  READINESS_CHECK_IDS,
  READINESS_CHECK_LABEL_RU,
  type LiveReadiness,
  type ReadinessAutoProof,
  type ReadinessCheckId,
} from "@cad/shared";
import { authHeaders, gatewayHttp } from "../lib/apiBase";
import type { AuthUser } from "./App";
import { TechBackground } from "./TechBackground";
import "./auth.css";

type NeedsAttentionRow = {
  id: string;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  guided_state: string | null;
  status: string;
  failure_reason: string | null;
  notional_usdt: number;
  started_at: number;
  mode: string;
};

type SmokeEvidenceRow = {
  id: string;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  guided_state: string | null;
  status: string;
  mode: string;
  notional_usdt: number;
  realized_pnl_usdt: number | null;
  started_at: number;
  ended_at: number | null;
};

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

type CredRow = {
  id: string;
  exchange: string;
  label: string;
  api_key_hint: string;
  withdrawal_enabled: boolean;
  rotated_at: string | null;
};

type SettingRow = {
  key: string;
  value_json: unknown;
  updated_at: string;
};

type UserRow = {
  id: string;
  login: string;
  role: string;
  created_at: string;
};

type CreatedCreds = {
  login: string;
  password: string;
  role: string;
};

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function AdminPanel({
  user,
  onBack,
  onLogout,
}: {
  user: AuthUser;
  onBack: () => void;
  onLogout: () => void;
}) {
  const [credentials, setCredentials] = useState<CredRow[]>([]);
  const [checklist, setChecklist] = useState<string[]>([]);
  const [settings, setSettings] = useState<SettingRow[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedCreds | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [createRole, setCreateRole] = useState<"operator" | "admin">(
    "operator",
  );
  const [creating, setCreating] = useState(false);

  const [exchange, setExchange] = useState("bybit");
  const [label, setLabel] = useState("default");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [passphrase, setPassphrase] = useState("");

  const [tgEnabled, setTgEnabled] = useState(false);
  const [tgChatId, setTgChatId] = useState("");
  const [tgToken, setTgToken] = useState("");
  const [tgTokenHint, setTgTokenHint] = useState("");
  const [tgTokenSet, setTgTokenSet] = useState(false);
  const [tgReady, setTgReady] = useState(false);
  const [tgSource, setTgSource] = useState("off");
  const [tgBusy, setTgBusy] = useState(false);
  const [tgTokenReady, setTgTokenReady] = useState(false);
  const [tgPairCode, setTgPairCode] = useState<string | null>(null);
  const [tgPairLeft, setTgPairLeft] = useState(0);
  const [tgPairInstruction, setTgPairInstruction] = useState<string | null>(
    null,
  );
  const [tgNotifyStart, setTgNotifyStart] = useState(false);
  const [tgStuckMin, setTgStuckMin] = useState("45");

  const [notional, setNotional] = useState("500");
  const [notionalMode, setNotionalMode] = useState<"fixed" | "auto">("fixed");
  const [minNet, setMinNet] = useState("-0.2");
  const [maxNotional, setMaxNotional] = useState("50");
  const [maxDaily, setMaxDaily] = useState("200");
  const [warnNotional, setWarnNotional] = useState("40");
  const [routeMaxFee, setRouteMaxFee] = useState("0.5");
  const [guidedEnabled, setGuidedEnabled] = useState(true);
  const [guidedPaper, setGuidedPaper] = useState(false);
  const [guidedSpot, setGuidedSpot] = useState(true);
  const [guidedRebal, setGuidedRebal] = useState(true);
  const [guidedWd, setGuidedWd] = useState(true);
  const [killSwitch, setKillSwitch] = useState(false);
  const [auditItems, setAuditItems] = useState<
    Array<{
      id: string;
      login: string | null;
      action: string;
      meta: unknown;
      created_at: number;
    }>
  >([]);
  const [readiness, setReadiness] = useState<LiveReadiness | null>(null);
  const [proofs, setProofs] = useState<ReadinessAutoProof[]>([]);
  const [smokeMax, setSmokeMax] = useState("50");
  const [needsAttention, setNeedsAttention] = useState<NeedsAttentionRow[]>(
    [],
  );
  const [needsAttentionN, setNeedsAttentionN] = useState(0);
  const [smokeEvidence, setSmokeEvidence] = useState<SmokeEvidenceRow[]>([]);
  const [equalizeBusy, setEqualizeBusy] = useState(false);
  const [equalizeMsg, setEqualizeMsg] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [readinessBusy, setReadinessBusy] = useState(false);
  const [eqRequireConfirm, setEqRequireConfirm] = useState(false);
  const [eqExecute, setEqExecute] = useState(false);
  const [eqShadowOnly, setEqShadowOnly] = useState(true);

  const loadReadiness = async () => {
    const rRes = await fetch(`${gatewayHttp()}/api/admin/readiness`, {
      credentials: "include",
      headers: authHeaders(),
    });
    if (!rRes.ok) return;
    const rData = (await rRes.json()) as {
      readiness: LiveReadiness;
      proofs: ReadinessAutoProof[];
      smoke_max_notional_usdt: number;
      needs_attention: NeedsAttentionRow[];
      needs_attention_count: number;
      smoke_evidence?: SmokeEvidenceRow[];
    };
    setReadiness(rData.readiness);
    setProofs(rData.proofs ?? []);
    setSmokeMax(String(rData.smoke_max_notional_usdt ?? 50));
    setNeedsAttention(rData.needs_attention ?? []);
    setNeedsAttentionN(rData.needs_attention_count ?? 0);
    setSmokeEvidence(rData.smoke_evidence ?? []);
  };

  const load = async () => {
    setErr(null);
    const [cRes, sRes, uRes, aRes] = await Promise.all([
      fetch(`${gatewayHttp()}/api/admin/credentials`, {
        credentials: "include",
        headers: authHeaders(),
      }),
      fetch(`${gatewayHttp()}/api/admin/settings`, {
        credentials: "include",
        headers: authHeaders(),
      }),
      fetch(`${gatewayHttp()}/api/admin/users`, {
        credentials: "include",
        headers: authHeaders(),
      }),
      fetch(`${gatewayHttp()}/api/admin/audit?limit=40`, {
        credentials: "include",
        headers: authHeaders(),
      }),
    ]);
    if (!cRes.ok || !sRes.ok) {
      setErr("Нет доступа к админ API");
      return;
    }
    const cData = (await cRes.json()) as {
      credentials: CredRow[];
      checklist: string[];
    };
    const sData = (await sRes.json()) as { settings: SettingRow[] };
    setCredentials(cData.credentials);
    setChecklist(cData.checklist);
    setSettings(sData.settings);
    for (const s of sData.settings) {
      if (s.key === "reference_notional_usdt") setNotional(String(s.value_json));
      if (s.key === "reference_notional_mode")
        setNotionalMode(s.value_json === "auto" ? "auto" : "fixed");
      if (s.key === "min_net_pct") setMinNet(String(s.value_json));
      if (s.key === "max_notional_usdt") setMaxNotional(String(s.value_json));
      if (s.key === "max_daily_notional_usdt") setMaxDaily(String(s.value_json));
      if (s.key === "warn_notional_usdt") setWarnNotional(String(s.value_json));
      if (s.key === "route_max_fee_usdt") setRouteMaxFee(String(s.value_json));
      if (s.key === "guided_round_enabled") setGuidedEnabled(s.value_json === true);
      if (s.key === "guided_round_paper") setGuidedPaper(s.value_json !== false);
      if (s.key === "guided_round_spot_execute")
        setGuidedSpot(s.value_json === true);
      if (s.key === "guided_round_rebalance_execute")
        setGuidedRebal(s.value_json === true);
      if (s.key === "guided_round_withdraw_execute")
        setGuidedWd(s.value_json === true);
      if (s.key === "guided_kill_switch") setKillSwitch(s.value_json === true);
      if (s.key === "equalize_require_confirm")
        setEqRequireConfirm(s.value_json === true);
      if (s.key === "guided_round_equalize_execute")
        setEqExecute(s.value_json === true);
      if (s.key === "equalize_shadow_only")
        setEqShadowOnly(s.value_json !== false);
    }
    if (uRes.ok) {
      const uData = (await uRes.json()) as { users: UserRow[] };
      setUsers(uData.users);
    }
    if (aRes.ok) {
      const aData = (await aRes.json()) as { items: typeof auditItems };
      setAuditItems(aData.items ?? []);
    }
    await loadReadiness();
    await loadTelegram();
  };

  const loadTelegram = async () => {
    try {
      const res = await fetch(`${gatewayHttp()}/api/admin/telegram`, {
        credentials: "include",
        headers: authHeaders(),
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        enabled?: boolean;
        chat_id?: string;
        token_set?: boolean;
        token_hint?: string;
        ready?: boolean;
        source?: string;
        token_ready?: boolean;
        pair?: {
          active?: boolean;
          code?: string | null;
          seconds_left?: number;
          linked_chat_id?: string | null;
        };
        notify_round_start?: boolean;
        stuck_min?: number;
      };
      setTgEnabled(data.enabled === true);
      setTgChatId(data.chat_id ?? "");
      setTgTokenSet(data.token_set === true);
      setTgTokenHint(data.token_hint ?? "");
      setTgReady(data.ready === true);
      setTgSource(data.source ?? "off");
      setTgTokenReady(data.token_ready === true || data.token_set === true);
      setTgNotifyStart(data.notify_round_start === true);
      if (typeof data.stuck_min === "number" && Number.isFinite(data.stuck_min)) {
        setTgStuckMin(String(data.stuck_min));
      }
      if (data.pair?.active && data.pair.code) {
        setTgPairCode(data.pair.code);
        setTgPairLeft(data.pair.seconds_left ?? 0);
      } else if (!data.pair?.active) {
        setTgPairCode(null);
        setTgPairLeft(0);
        setTgPairInstruction(null);
      }
    } catch {
      /* ignore */
    }
  };

  const saveTelegram = async () => {
    setTgBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const stuckN = Number(tgStuckMin);
      const body: Record<string, unknown> = {
        enabled: tgEnabled,
        chat_id: tgChatId.trim(),
        notify_round_start: tgNotifyStart,
        stuck_min: Number.isFinite(stuckN) ? stuckN : 45,
      };
      if (tgToken.trim()) body.bot_token = tgToken.trim();
      const res = await fetch(`${gatewayHttp()}/api/admin/telegram`, {
        method: "PUT",
        credentials: "include",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        enabled?: boolean;
        chat_id?: string;
        token_set?: boolean;
        token_hint?: string;
        ready?: boolean;
        source?: string;
        notify_round_start?: boolean;
        stuck_min?: number;
      };
      if (!res.ok) {
        setErr(data.message ?? data.error ?? "Не удалось сохранить Telegram");
        return;
      }
      setTgToken("");
      setTgEnabled(data.enabled === true);
      setTgChatId(data.chat_id ?? tgChatId);
      setTgTokenSet(data.token_set === true);
      setTgTokenHint(data.token_hint ?? "");
      setTgReady(data.ready === true);
      setTgSource(data.source ?? "db");
      setTgNotifyStart(data.notify_round_start === true);
      if (typeof data.stuck_min === "number") {
        setTgStuckMin(String(data.stuck_min));
      }
      setMsg(
        data.ready
          ? "Telegram сохранён · готов к отправке"
          : "Telegram сохранён · включите + token + chat id",
      );
    } finally {
      setTgBusy(false);
    }
  };

  /** Sends current MIDAS/self-diag snapshot to Telegram. */
  const checkTelegram = async () => {
    setTgBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const res = await fetch(`${gatewayHttp()}/api/admin/telegram-check`, {
        method: "POST",
        credentials: "include",
        headers: authHeaders({ "content-type": "application/json" }),
        body: "{}",
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        ok?: boolean;
        snapshot?: { mode?: string; venues_online?: number; venues_total?: number };
      };
      if (!res.ok) {
        setErr(data.error ?? "Проверка не отправилась");
        return;
      }
      const snap = data.snapshot;
      setMsg(
        snap
          ? `Проверка отправлена в TG · ${snap.mode ?? "?"} · venues ${snap.venues_online ?? "?"}/${snap.venues_total ?? "?"}`
          : "Проверка отправлена в Telegram",
      );
    } finally {
      setTgBusy(false);
    }
  };

  const startTelegramPair = async () => {
    setTgBusy(true);
    setMsg(null);
    setErr(null);
    try {
      // Persist token / enable before pairing (token required for getUpdates)
      const body: Record<string, unknown> = {
        enabled: true,
        chat_id: tgChatId.trim(),
      };
      if (tgToken.trim()) body.bot_token = tgToken.trim();
      const saveRes = await fetch(`${gatewayHttp()}/api/admin/telegram`, {
        method: "PUT",
        credentials: "include",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(body),
      });
      const saveData = (await saveRes.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        token_set?: boolean;
        token_hint?: string;
      };
      if (!saveRes.ok) {
        setErr(
          saveData.message ?? saveData.error ?? "Сначала сохраните bot token",
        );
        return;
      }
      if (tgToken.trim()) setTgToken("");
      setTgEnabled(true);
      setTgTokenSet(saveData.token_set === true || tgTokenSet);
      if (saveData.token_hint) setTgTokenHint(saveData.token_hint);
      setTgTokenReady(true);

      const res = await fetch(`${gatewayHttp()}/api/admin/telegram/pair`, {
        method: "POST",
        credentials: "include",
        headers: authHeaders({ "content-type": "application/json" }),
        body: "{}",
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        code?: string;
        seconds_left?: number;
        instruction?: string;
      };
      if (!res.ok) {
        setErr(data.message ?? data.error ?? "Не удалось начать привязку");
        return;
      }
      setTgPairCode(data.code ?? null);
      setTgPairLeft(data.seconds_left ?? 600);
      setTgPairInstruction(data.instruction ?? null);
      setMsg("Код привязки создан — отправьте его боту в Telegram");
    } finally {
      setTgBusy(false);
    }
  };

  const cancelTelegramPair = async () => {
    await fetch(`${gatewayHttp()}/api/admin/telegram/pair`, {
      method: "DELETE",
      credentials: "include",
      headers: authHeaders(),
    });
    setTgPairCode(null);
    setTgPairLeft(0);
    setTgPairInstruction(null);
    setMsg("Привязка отменена");
  };

  useEffect(() => {
    if (!tgPairCode) return;
    const id = window.setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(`${gatewayHttp()}/api/admin/telegram/pair`, {
            credentials: "include",
            headers: authHeaders(),
          });
          if (!res.ok) return;
          const data = (await res.json()) as {
            active?: boolean;
            linked?: boolean;
            chat_id?: string;
            seconds_left?: number;
            code?: string | null;
            status?: {
              enabled?: boolean;
              chat_id?: string;
              ready?: boolean;
              source?: string;
              token_set?: boolean;
              token_hint?: string;
            };
          };
          if (data.linked && data.chat_id) {
            setTgPairCode(null);
            setTgPairLeft(0);
            setTgPairInstruction(null);
            setTgChatId(data.chat_id);
            setTgEnabled(true);
            setTgReady(true);
            setTgSource(data.status?.source ?? "db");
            if (data.status?.token_hint) setTgTokenHint(data.status.token_hint);
            setMsg(`Чат привязан · chat_id ${data.chat_id}`);
            return;
          }
          if (data.active) {
            setTgPairLeft(data.seconds_left ?? 0);
            if (data.code) setTgPairCode(data.code);
          } else {
            setTgPairCode(null);
            setTgPairLeft(0);
            setTgPairInstruction(null);
          }
        } catch {
          /* ignore */
        }
      })();
    }, 2000);
    return () => window.clearInterval(id);
  }, [tgPairCode]);

  const saveReadiness = async (body: Record<string, unknown>) => {
    setReadinessBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const res = await fetch(`${gatewayHttp()}/api/admin/readiness`, {
        method: "PUT",
        credentials: "include",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        readiness?: LiveReadiness;
        proofs?: ReadinessAutoProof[];
        smoke_max_notional_usdt?: number;
        needs_attention?: NeedsAttentionRow[];
        needs_attention_count?: number;
      };
      if (!res.ok) {
        setErr(data.error ?? "Не удалось сохранить готовность");
        return;
      }
      if (data.readiness) setReadiness(data.readiness);
      if (data.proofs) setProofs(data.proofs);
      if (data.smoke_max_notional_usdt != null)
        setSmokeMax(String(data.smoke_max_notional_usdt));
      if (data.needs_attention) setNeedsAttention(data.needs_attention);
      if (data.needs_attention_count != null)
        setNeedsAttentionN(data.needs_attention_count);
      setMsg("Готовность обновлена");
    } finally {
      setReadinessBusy(false);
    }
  };

  const toggleCheck = (id: ReadinessCheckId, checked: boolean) => {
    if (!readiness) return;
    void saveReadiness({
      checks: {
        ...Object.fromEntries(
          READINESS_CHECK_IDS.map((cid) => [
            cid,
            { checked: readiness.checks[cid]?.checked === true },
          ]),
        ),
        [id]: { checked },
      },
    });
  };

  useEffect(() => {
    void load();
  }, []);

  const createUser = async () => {
    setMsg(null);
    setErr(null);
    setCreating(true);
    try {
      const res = await fetch(`${gatewayHttp()}/api/admin/users`, {
        method: "POST",
        credentials: "include",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ role: createRole }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        user?: CreatedCreds & { id: string };
      };
      if (!res.ok || !body.user) {
        setErr(body.error ?? "Не удалось создать пользователя");
        return;
      }
      setCreated({
        login: body.user.login,
        password: body.user.password,
        role: body.user.role,
      });
      setCopied(null);
      await load();
    } finally {
      setCreating(false);
    }
  };

  const saveCred = async () => {
    setMsg(null);
    setErr(null);
    const res = await fetch(`${gatewayHttp()}/api/admin/credentials`, {
      method: "PUT",
      credentials: "include",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        exchange,
        label,
        api_key: apiKey,
        api_secret: apiSecret,
        passphrase: passphrase || undefined,
        withdrawal_enabled: false,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      api_key_hint?: string;
    };
    if (!res.ok) {
      setErr(body.error ?? "Ошибка сохранения ключа");
      return;
    }
    setApiKey("");
    setApiSecret("");
    setPassphrase("");
    setMsg(`Ключ сохранён. Balance Worker перейдёт на live без редеплоя UI.`);
    await load();
  };

  const saveSetting = async (key: string, value: unknown) => {
    setMsg(null);
    setErr(null);
    const res = await fetch(`${gatewayHttp()}/api/admin/settings`, {
      method: "PUT",
      credentials: "include",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ key, value }),
    });
    if (!res.ok) {
      setErr("Не удалось сохранить настройку");
      return;
    }
    setMsg(`Настройка «${key}» обновлена`);
    await load();
  };

  const onCopy = async (key: string, value: string) => {
    const ok = await copyText(value);
    if (ok) setCopied(key);
  };

  return (
    <div className="admin-shell">
      <TechBackground />
      <header className="admin-top">
        <div>
          <div className="auth-brand">CAD · Админ</div>
          <div className="auth-hint">{user.email}</div>
        </div>
        <div className="admin-actions">
          <button type="button" className="link-btn" onClick={onBack}>
            К терминалу
          </button>
          <button type="button" className="link-btn" onClick={onLogout}>
            Выйти
          </button>
        </div>
      </header>

      {msg ? <div className="admin-ok">{msg}</div> : null}
      {err ? <div className="auth-error">{err}</div> : null}

      <section className="admin-section">
        <h2>Пользователи</h2>
        <p className="auth-hint">
          Без саморегистрации. Логин и пароль генерируются при создании —
          покажите один раз.
        </p>
        <div className="admin-actions" style={{ marginTop: "0.65rem" }}>
          <label>
            Роль
            <select
              value={createRole}
              onChange={(e) =>
                setCreateRole(e.target.value === "admin" ? "admin" : "operator")
              }
            >
              <option value="operator">operator</option>
              <option value="admin">admin</option>
            </select>
          </label>
          <button
            type="button"
            disabled={creating}
            onClick={() => void createUser()}
          >
            {creating ? "…" : "Создать пользователя"}
          </button>
        </div>
        <ul className="users-list">
          {users.map((u) => (
            <li key={u.id}>
              <span>{u.login}</span>
              <span>{u.role}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="admin-section">
        <h2>Чеклист ключа API</h2>
        <ul>
          {checklist.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <p className="warn">
          Withdraw через продукт запрещён. withdrawal_enabled всегда false.
        </p>
      </section>

      <section className="admin-section">
        <h2>Ключи бирж (AES-GCM)</h2>
        <div className="admin-grid">
          <label>
            Биржа
            <select
              value={exchange}
              onChange={(e) => setExchange(e.target.value)}
            >
              <option value="bybit">Bybit</option>
              <option value="gate">Gate</option>
              <option value="bingx">BingX</option>
              <option value="okx">OKX</option>
              <option value="bitunix">Bitunix</option>
              <option value="coinw">CoinW</option>
              <option value="phemex">Phemex</option>
              <option value="xt">XT</option>
              <option value="blofin">BloFin</option>
            </select>
          </label>
          <label>
            Метка
            <input value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label>
            API key
            <input
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="off"
            />
          </label>
          <label>
            API secret
            <input
              type="password"
              value={apiSecret}
              onChange={(e) => setApiSecret(e.target.value)}
              autoComplete="off"
            />
          </label>
          <label>
            Passphrase
            {exchange === "okx" ||
            exchange === "kucoin" ||
            exchange === "blofin"
              ? " (обязателен)"
              : " (опц.)"}
            <input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              autoComplete="off"
              placeholder={
                exchange === "okx" ||
                exchange === "kucoin" ||
                exchange === "blofin"
                  ? `обязателен для ${exchange}`
                  : ""
              }
            />
          </label>
        </div>
        <button type="button" onClick={() => void saveCred()}>
          Сохранить ключ
        </button>
        <table className="admin-table">
          <thead>
            <tr>
              <th>Биржа</th>
              <th>Метка</th>
              <th>Ключ</th>
              <th>Withdraw</th>
              <th>Ротация</th>
            </tr>
          </thead>
          <tbody>
            {credentials.length === 0 ? (
              <tr>
                <td colSpan={5}>Пока нет сохранённых ключей</td>
              </tr>
            ) : (
              credentials.map((c) => (
                <tr key={c.id}>
                  <td>{c.exchange}</td>
                  <td>{c.label}</td>
                  <td>{c.api_key_hint}</td>
                  <td>{c.withdrawal_enabled ? "ON" : "OFF"}</td>
                  <td>{c.rotated_at ?? "—"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="admin-section">
        <h2>Telegram ops (MIDAS)</h2>
        <p style={{ marginTop: 0, opacity: 0.85 }}>
          1) Вставьте token от @BotFather · 2) «Привязать чат» → код · 3)
          отправьте код боту · 4) «Проверка» шлёт снимок состояния.
          {tgSource !== "off" ? ` · источник: ${tgSource}` : ""}
          {tgReady ? " · готов" : " · не готов"}
        </p>
        <div className="admin-grid">
          <label>
            <input
              type="checkbox"
              checked={tgEnabled}
              onChange={(e) => setTgEnabled(e.target.checked)}
            />{" "}
            Включено
          </label>
          <label>
            Bot token
            {tgTokenSet ? ` (сейчас ${tgTokenHint || "••••"})` : ""}
            <input
              type="password"
              value={tgToken}
              onChange={(e) => setTgToken(e.target.value)}
              placeholder={
                tgTokenSet ? "оставить пустым = не менять" : "от @BotFather"
              }
              autoComplete="off"
            />
          </label>
          <label>
            Chat ID (после привязки)
            <input
              value={tgChatId}
              onChange={(e) => setTgChatId(e.target.value)}
              placeholder="заполнится кодом привязки"
              autoComplete="off"
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={tgNotifyStart}
              onChange={(e) => setTgNotifyStart(e.target.checked)}
            />{" "}
            Уведомлять о старте круга
          </label>
          <label>
            Stuck порог (мин)
            <input
              type="number"
              min={10}
              max={180}
              value={tgStuckMin}
              onChange={(e) => setTgStuckMin(e.target.value)}
            />
          </label>
        </div>
        <p style={{ margin: "0.5rem 0 0", opacity: 0.8, fontSize: "0.9em" }}>
          В боте: /status — снимок · /help — команды. Старт круга по умолчанию
          выкл (антиспам).
        </p>
        {tgPairCode ? (
          <div
            style={{
              margin: "0.75rem 0",
              padding: "0.75rem 1rem",
              border: "1px solid rgba(255,255,255,0.15)",
              borderRadius: 8,
            }}
          >
            <div style={{ fontFamily: "ui-monospace, monospace", fontSize: "1.25rem" }}>
              {tgPairCode}
            </div>
            <p style={{ margin: "0.5rem 0 0", opacity: 0.85, whiteSpace: "pre-wrap" }}>
              {tgPairInstruction ??
                `Отправьте боту: /start ${tgPairCode}`}
              {tgPairLeft > 0 ? `\nКод живёт ещё ~${tgPairLeft}с` : ""}
            </p>
            <button
              type="button"
              disabled={tgBusy}
              onClick={() => void cancelTelegramPair()}
              style={{ marginTop: "0.5rem" }}
            >
              Отменить привязку
            </button>
          </div>
        ) : null}
        <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={tgBusy}
            onClick={() => void saveTelegram()}
          >
            Сохранить
          </button>
          <button
            type="button"
            disabled={tgBusy || (!tgTokenReady && !tgToken.trim())}
            onClick={() => void startTelegramPair()}
          >
            Привязать чат
          </button>
          <button
            type="button"
            disabled={tgBusy || !tgReady}
            onClick={() => void checkTelegram()}
          >
            Проверка
          </button>
        </div>
      </section>

      <section className="admin-section">
        <h2>
          Готовность (Go/No-Go){" "}
          <span
            className="mono"
            style={{
              fontSize: "0.85em",
              color: readiness?.go ? "#3ecf8e" : "#f0b90b",
            }}
          >
            {readiness?.go ? "GO" : "NO-GO"}
          </span>
        </h2>
        <div className="admin-grid">
          <label>
            smoke_max_notional_usdt
            <input
              value={smokeMax}
              onChange={(e) => setSmokeMax(e.target.value)}
            />
          </label>
        </div>
        <ul className="admin-readiness-list">
          {READINESS_CHECK_IDS.map((id) => {
            const proof = proofs.find((p) => p.id === id);
            const checked = readiness?.checks[id]?.checked === true;
            return (
              <li key={id}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={readinessBusy || !readiness}
                    onChange={(e) => toggleCheck(id, e.target.checked)}
                  />{" "}
                  {READINESS_CHECK_LABEL_RU[id]}
                </label>
                {proof ? (
                  <span
                    className="mono"
                    style={{
                      marginLeft: 8,
                      color: proof.ok ? "#3ecf8e" : "#f07178",
                      fontSize: "0.78em",
                    }}
                    title={proof.proof ?? undefined}
                  >
                    auto: {proof.detail}
                    {proof.proof ? ` · id ${shortId(proof.proof)}` : ""}
                  </span>
                ) : null}
                {!proof && readiness?.checks[id]?.note ? (
                  <span
                    className="mono"
                    style={{ marginLeft: 8, fontSize: "0.78em", opacity: 0.75 }}
                  >
                    note: {readiness.checks[id].note}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
        <div className="admin-actions">
          <button
            type="button"
            disabled={readinessBusy}
            onClick={() =>
              void saveReadiness({
                smoke_max_notional_usdt: Number(smokeMax),
              })
            }
          >
            Сохранить smoke max
          </button>
          <button
            type="button"
            disabled={readinessBusy || !!readiness?.go}
            onClick={() => void saveReadiness({ go: true })}
          >
            Выставить Go
          </button>
          <input
            placeholder="причина revoke"
            value={revokeReason}
            onChange={(e) => setRevokeReason(e.target.value)}
            style={{ maxWidth: 160 }}
          />
          <button
            type="button"
            disabled={readinessBusy || !readiness?.go}
            onClick={() =>
              void saveReadiness({
                go: false,
                revoke_reason: revokeReason || "revoked",
              })
            }
          >
            Revoke Go
          </button>
          <button
            type="button"
            disabled={readinessBusy}
            onClick={() => void loadReadiness()}
          >
            Обновить proofs
          </button>
          <button
            type="button"
            disabled={equalizeBusy}
            onClick={() => {
              void (async () => {
                setEqualizeBusy(true);
                setEqualizeMsg(null);
                setErr(null);
                try {
                  const res = await fetch(
                    `${gatewayHttp()}/api/admin/equalize-now`,
                    {
                      method: "POST",
                      credentials: "include",
                      headers: authHeaders({
                        "content-type": "application/json",
                      }),
                      body: JSON.stringify({ execute: false }),
                    },
                  );
                  const data = (await res.json()) as {
                    message?: string;
                    mode?: string;
                    plan?: {
                      skipped_reason?: string;
                      legs?: unknown[];
                      est_fee_usdt?: number;
                    };
                    error?: string;
                  };
                  if (!res.ok) {
                    setErr(data.error ?? data.message ?? "equalize failed");
                    return;
                  }
                  setEqualizeMsg(
                    data.message ??
                      `${data.mode} · legs ${data.plan?.legs?.length ?? 0}`,
                  );
                  setMsg("Equalize plan записан (shadow)");
                } catch {
                  setErr("Сеть недоступна");
                } finally {
                  setEqualizeBusy(false);
                }
              })();
            }}
          >
            {equalizeBusy ? "…" : "Выровнять сейчас"}
          </button>
          {equalizeMsg ? (
            <span className="mono" style={{ fontSize: "0.8em" }}>
              {equalizeMsg}
            </span>
          ) : null}
        </div>
        <p
          className="admin-hint"
          style={needsAttentionN > 0 ? { color: "#f07178" } : undefined}
        >
          needs_attention: {needsAttentionN}
        </p>
        {needsAttention.length > 0 ? (
          <table className="admin-table">
            <thead>
              <tr>
                <th>Когда</th>
                <th>Пара</th>
                <th>Маршрут</th>
                <th>Сумма</th>
                <th>Причина</th>
              </tr>
            </thead>
            <tbody>
              {needsAttention.map((t) => (
                <tr key={t.id}>
                  <td className="mono">
                    {new Date(t.started_at).toLocaleString("ru-RU")}
                  </td>
                  <td className="mono">{t.symbol}</td>
                  <td className="mono">
                    {t.buy_exchange}→{t.sell_exchange}
                  </td>
                  <td className="mono">{t.notional_usdt}</td>
                  <td className="mono" style={{ maxWidth: 220 }}>
                    {t.failure_reason ?? t.guided_state ?? t.status}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        <h3 style={{ marginTop: "1.1rem", fontSize: "0.95rem" }}>
          Smoke evidence (последние guided)
        </h3>
        <p className="admin-hint">
          Только ids / маршрут / статус — без секретов. Для сверки с smoke-log.
        </p>
        <table className="admin-table">
          <thead>
            <tr>
              <th>id</th>
              <th>Когда</th>
              <th>mode</th>
              <th>Маршрут</th>
              <th>$</th>
              <th>status</th>
              <th>pnl</th>
            </tr>
          </thead>
          <tbody>
            {smokeEvidence.length === 0 ? (
              <tr>
                <td colSpan={7}>Пока пусто</td>
              </tr>
            ) : (
              smokeEvidence.map((t) => (
                <tr key={t.id}>
                  <td className="mono" title={t.id}>
                    {shortId(t.id)}
                  </td>
                  <td className="mono">
                    {new Date(t.started_at).toLocaleString("ru-RU")}
                  </td>
                  <td className="mono">{t.mode}</td>
                  <td className="mono">
                    {t.buy_exchange}→{t.sell_exchange} {t.symbol}
                  </td>
                  <td className="mono">{t.notional_usdt}</td>
                  <td className="mono">
                    {t.guided_state ?? t.status}
                  </td>
                  <td className="mono">
                    {t.realized_pnl_usdt != null
                      ? t.realized_pnl_usdt.toFixed(2)
                      : "—"}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="admin-section">
        <h2>Guided Round</h2>
        <div className="admin-grid">
          <label>
            <input
              type="checkbox"
              checked={guidedEnabled}
              onChange={(e) => setGuidedEnabled(e.target.checked)}
            />{" "}
            enabled
          </label>
          <label>
            <input
              type="checkbox"
              checked={guidedPaper}
              onChange={(e) => setGuidedPaper(e.target.checked)}
            />{" "}
            paper (учебный)
          </label>
          <label>
            <input
              type="checkbox"
              checked={guidedSpot}
              onChange={(e) => setGuidedSpot(e.target.checked)}
            />{" "}
            spot execute
          </label>
          <label>
            <input
              type="checkbox"
              checked={guidedRebal}
              onChange={(e) => setGuidedRebal(e.target.checked)}
            />{" "}
            rebalance execute
          </label>
          <label>
            <input
              type="checkbox"
              checked={guidedWd}
              onChange={(e) => setGuidedWd(e.target.checked)}
            />{" "}
            withdraw execute
          </label>
          <label>
            <input
              type="checkbox"
              checked={killSwitch}
              onChange={(e) => setKillSwitch(e.target.checked)}
            />{" "}
            kill-switch (стоп live)
          </label>
          <label>
            <input
              type="checkbox"
              checked={eqExecute}
              onChange={(e) => setEqExecute(e.target.checked)}
            />{" "}
            equalize execute
          </label>
          <label>
            <input
              type="checkbox"
              checked={eqShadowOnly}
              onChange={(e) => setEqShadowOnly(e.target.checked)}
            />{" "}
            equalize shadow only
          </label>
          <label>
            <input
              type="checkbox"
              checked={eqRequireConfirm}
              onChange={(e) => setEqRequireConfirm(e.target.checked)}
            />{" "}
            equalize require confirm (F3)
          </label>
          <label>
            max_notional_usdt
            <input
              value={maxNotional}
              onChange={(e) => setMaxNotional(e.target.value)}
            />
          </label>
          <label>
            max_daily_notional_usdt
            <input
              value={maxDaily}
              onChange={(e) => setMaxDaily(e.target.value)}
            />
          </label>
          <label>
            warn_notional_usdt
            <input
              value={warnNotional}
              onChange={(e) => setWarnNotional(e.target.value)}
            />
          </label>
          <label>
            route_max_fee_usdt
            <input
              value={routeMaxFee}
              onChange={(e) => setRouteMaxFee(e.target.value)}
              title="Сети с fee выше этого порога отсекаются"
            />
          </label>
        </div>
        <div className="admin-actions">
          <button
            type="button"
            onClick={() => {
              void (async () => {
                await saveSetting("guided_round_enabled", guidedEnabled);
                await saveSetting("guided_round_paper", guidedPaper);
                await saveSetting("guided_round_spot_execute", guidedSpot);
                await saveSetting(
                  "guided_round_rebalance_execute",
                  guidedRebal,
                );
                await saveSetting("guided_round_withdraw_execute", guidedWd);
                await saveSetting("guided_kill_switch", killSwitch);
                await saveSetting("guided_round_equalize_execute", eqExecute);
                await saveSetting("equalize_shadow_only", eqShadowOnly);
                await saveSetting("equalize_require_confirm", eqRequireConfirm);
                await saveSetting("max_notional_usdt", Number(maxNotional));
                await saveSetting(
                  "max_daily_notional_usdt",
                  Number(maxDaily),
                );
                await saveSetting("warn_notional_usdt", Number(warnNotional));
                await saveSetting("route_max_fee_usdt", Number(routeMaxFee));
                setMsg("Guided-настройки сохранены");
                void load();
              })();
            }}
          >
            Сохранить Guided
          </button>
        </div>
      </section>

      <section className="admin-section">
        <h2>Audit (последние)</h2>
        <table className="admin-table">
          <thead>
            <tr>
              <th>Время</th>
              <th>Кто</th>
              <th>Action</th>
              <th>Meta</th>
            </tr>
          </thead>
          <tbody>
            {auditItems.length === 0 ? (
              <tr>
                <td colSpan={4}>Пока пусто</td>
              </tr>
            ) : (
              auditItems.map((a) => (
                <tr key={a.id}>
                  <td className="mono">
                    {new Date(a.created_at).toLocaleString("ru-RU")}
                  </td>
                  <td>{a.login ?? "—"}</td>
                  <td className="mono">{a.action}</td>
                  <td className="mono" style={{ maxWidth: 280 }}>
                    {JSON.stringify(a.meta)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="admin-section">
        <h2>Runtime-настройки</h2>
        <div className="admin-grid">
          <label>
            reference_notional_usdt
            <input
              value={notional}
              onChange={(e) => setNotional(e.target.value)}
            />
          </label>
          <label>
            reference_notional_mode
            <select
              value={notionalMode}
              onChange={(e) =>
                setNotionalMode(e.target.value === "auto" ? "auto" : "fixed")
              }
            >
              <option value="fixed">fixed</option>
              <option value="auto">auto</option>
            </select>
          </label>
          <label>
            min_net_pct
            <input value={minNet} onChange={(e) => setMinNet(e.target.value)} />
          </label>
        </div>
        <div className="admin-actions">
          <button
            type="button"
            onClick={() =>
              void saveSetting("reference_notional_usdt", Number(notional))
            }
          >
            Сохранить notional
          </button>
          <button
            type="button"
            onClick={() =>
              void saveSetting("reference_notional_mode", notionalMode)
            }
          >
            Сохранить mode
          </button>
          <button
            type="button"
            onClick={() => void saveSetting("min_net_pct", Number(minNet))}
          >
            Сохранить min net %
          </button>
        </div>
        <pre className="admin-pre">
          {JSON.stringify(settings, null, 2)}
        </pre>
      </section>

      {created ? (
        <div
          className="cred-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cred-modal-title"
        >
          <div className="cred-modal">
            <h3 id="cred-modal-title">Учётные данные созданы</h3>
            <p>
              Сохраните сейчас — пароль больше не показывается. Роль:{" "}
              {created.role}.
            </p>
            <div className="cred-row">
              <span>Логин</span>
              <div className="cred-copy">
                <code>{created.login}</code>
                <button
                  type="button"
                  onClick={() => void onCopy("login", created.login)}
                >
                  {copied === "login" ? "Скопировано" : "Копировать"}
                </button>
              </div>
            </div>
            <div className="cred-row">
              <span>Пароль</span>
              <div className="cred-copy">
                <code>{created.password}</code>
                <button
                  type="button"
                  onClick={() => void onCopy("password", created.password)}
                >
                  {copied === "password" ? "Скопировано" : "Копировать"}
                </button>
              </div>
            </div>
            <button type="button" onClick={() => setCreated(null)}>
              Закрыть
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
