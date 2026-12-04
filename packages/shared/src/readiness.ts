/** Live Go/No-Go readiness (ops hardening stage 2). */

export const READINESS_CHECK_IDS = [
  "keys_whitelist",
  "address_book",
  "balances_live",
  "paper_x3",
  "live_bybit_buy",
  "live_alt_buy",
  "abort_unwind",
  "kill_switch_drill",
  "runbook_ack",
  "feed_stable",
] as const;

export type ReadinessCheckId = (typeof READINESS_CHECK_IDS)[number];

/** Labels avoid hardcoding venue count — stays valid as EXCHANGE_IDS grows. */
export const READINESS_CHECK_LABEL_RU: Record<ReadinessCheckId, string> = {
  keys_whitelist: "Ключи spot+withdraw, IP whitelist на всех live-биржах",
  address_book: "Deposit-адреса продукта в whitelist вывода (каждая→остальные)",
  balances_live: "Балансы live на всех биржах, не stale",
  paper_x3: "≥ 3 paper completed",
  live_bybit_buy: "≥ 1 live completed, buy=Bybit (~$50)",
  live_alt_buy: "≥ 1 live completed, buy≠Bybit (Gate/BingX/OKX)",
  abort_unwind: "Abort до withdraw → unwind ok",
  kill_switch_drill: "Kill-switch drill: ON блокирует start",
  runbook_ack: "Runbook fee_spike / needs_attention прочитан",
  feed_stable: "Все биржи online ≥ 30 мин без reconnect-шторма",
};

/** Checks that can be auto-verified from DB. */
export const READINESS_AUTO_IDS: ReadinessCheckId[] = [
  "paper_x3",
  "live_bybit_buy",
  "live_alt_buy",
  "abort_unwind",
];

export interface LiveReadinessCheckState {
  checked: boolean;
  note?: string;
  proof?: string | null;
}

export interface LiveReadiness {
  version: 1;
  go: boolean;
  checks: Record<ReadinessCheckId, LiveReadinessCheckState>;
  go_set_at: number | null;
  go_set_by: string | null;
  revoked_at: number | null;
  revoke_reason: string | null;
}

export interface ReadinessAutoProof {
  id: ReadinessCheckId;
  ok: boolean;
  detail: string;
  proof?: string | null;
}

export const DEFAULT_SMOKE_MAX_NOTIONAL_USDT = 50;

export function emptyLiveReadiness(): LiveReadiness {
  const checks = {} as Record<ReadinessCheckId, LiveReadinessCheckState>;
  for (const id of READINESS_CHECK_IDS) {
    checks[id] = { checked: false, proof: null };
  }
  return {
    version: 1,
    go: false,
    checks,
    go_set_at: null,
    go_set_by: null,
    revoked_at: null,
    revoke_reason: null,
  };
}

export function normalizeLiveReadiness(raw: unknown): LiveReadiness {
  const base = emptyLiveReadiness();
  if (!raw || typeof raw !== "object") return base;
  const o = raw as Partial<LiveReadiness>;
  const checks = { ...base.checks };
  if (o.checks && typeof o.checks === "object") {
    for (const id of READINESS_CHECK_IDS) {
      const c = (o.checks as Record<string, LiveReadinessCheckState>)[id];
      if (c && typeof c === "object") {
        checks[id] = {
          checked: c.checked === true,
          note: typeof c.note === "string" ? c.note : undefined,
          proof: typeof c.proof === "string" ? c.proof : null,
        };
      }
    }
  }
  return {
    version: 1,
    go: o.go === true,
    checks,
    go_set_at: typeof o.go_set_at === "number" ? o.go_set_at : null,
    go_set_by: typeof o.go_set_by === "string" ? o.go_set_by : null,
    revoked_at: typeof o.revoked_at === "number" ? o.revoked_at : null,
    revoke_reason:
      typeof o.revoke_reason === "string" ? o.revoke_reason : null,
  };
}

export function allManualChecksDone(r: LiveReadiness): boolean {
  return READINESS_CHECK_IDS.every((id) => r.checks[id]?.checked === true);
}
