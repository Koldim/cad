import { useCallback, useEffect, useMemo, useState } from "react";
import { gatewayHttp } from "../../lib/apiBase";
import {
  fetchAutopilotPreflight,
  fetchAutopilotProcesses,
  fetchAutopilotSessionSummary,
  fetchAutopilotStatus,
  fetchWhitelistPending,
  refreshWhitelistPending,
  markWhitelistAdded,
  markWhitelistAddedBatch,
  clearAutopilotHalt,
  liquidateAutopilotAlts,
  fetchAutopilotEqualize,
  postAutopilotEqualize,
  sendAutopilotHeartbeat,
  setAutopilotMode,
  fetchMidas2Edges,
  fetchMidas2Float,
  fetchMidas2FloatRisk,
  fetchMidas2Kpi,
  type AutopilotCandidate,
  type CadProcess,
  type EqualizePlanView,
  type EqualizeProgressView,
  type Midas2BoardEdge,
  type Midas2FloatRiskStatus,
  type Midas2FloatStatus,
  type Midas2KpiStatus,
} from "../../lib/autopilotApi";
import type {
  ActiveRound,
  AutopilotMode,
  AutopilotStatusView,
  BoardRow,
  ExchangeHealth,
  ExchangeId,
  RouteSummary,
  SessionStats,
  SheetId,
  SkipReasonCode,
  VenueBalance,
  WhitelistPending,
} from "./types";
import { AmbientField } from "./components/AmbientField";
import { BalanceGrid } from "./components/BalanceGrid";
import { ConfirmArmed } from "./components/ConfirmArmed";
import { Dock } from "./components/Dock";
import { PowerControl } from "./components/PowerControl";
import { RoundsStrip } from "./components/RoundsStrip";
import { Sheet } from "./components/Sheet";
import "./shell.css";

const LABELS: Record<ExchangeId, string> = {
  kucoin: "KuCoin",
  bitunix: "Bitunix",
  coinw: "CoinW",
  phemex: "Phemex",
  xt: "XT",
  blofin: "BloFin",
  okx: "OKX",
  bybit: "Bybit",
  bingx: "BingX",
  gate: "Gate",
};

/** CORE4 live + cold residual labels for satellite strip. */
const ORDER: ExchangeId[] = [
  "bybit",
  "okx",
  "gate",
  "bingx",
  "bitunix",
  "coinw",
  "phemex",
  "xt",
  "blofin",
];

function mapPhase(p: CadProcess): ActiveRound["phase"] {
  if (p.kind === "veto_pending") return "veto";
  const phase = (p.panel.phase ?? "").toLowerCase();
  if (phase.includes("buy")) return "buy";
  if (phase.includes("withdraw") || phase.includes("вывод")) return "withdraw";
  if (phase.includes("deposit") || phase.includes("депоз")) return "deposit";
  if (phase.includes("sell") || phase.includes("продаж")) return "sell";
  if (phase.includes("equal")) return "equalize";
  return "buy";
}

/** Human why for board — skip «просто минус». */
function boardWhy(
  armable: boolean,
  netPct: number,
  reasons: string[],
): { code?: string; why: string | null } {
  if (armable) return { why: null };
  const text = reasons.join(" · ");
  if (/whitelist|proven|подтвержд/i.test(text)) {
    return { code: "proven", why: "белый список" };
  }
  if (/маршрут|сеть не готова|route/i.test(text)) {
    return { code: "aes", why: "маршрут закрыт" };
  }
  if (/thin|тонк/i.test(text)) {
    return { code: "thin", why: "тонкий стакан" };
  }
  if (/cooldown|пауз|route_cooldown/i.test(text)) {
    return { code: "cooldown", why: "пауза" };
  }
  if (/мало размера|cash|budget|баланс|headroom/i.test(text)) {
    return { code: "cash", why: "мало баланса" };
  }
  if (/эпизод младше|липкость/i.test(text)) {
    return { code: "aes", why: "ждём липкость" };
  }
  if (/AES\s*\d+\s*</i.test(text) || /оценка/i.test(text)) {
    return { code: "aes", why: "низкая оценка" };
  }
  if (/<\s*min|ниже мин|min \d/i.test(text) && netPct >= 0) {
    return { code: "aes", why: "ниже мин. %" };
  }
  // Pure negative edge — % already tells the story.
  if (netPct < 0) return { code: "aes", why: null };
  return { code: "aes", why: "не берём" };
}

function candidatesToBoard(cands: AutopilotCandidate[]): BoardRow[] {
  return cands.map((c) => {
    const asset = c.symbol.split("/")[0]?.toUpperCase() ?? c.symbol;
    const { code, why } = boardWhy(c.armable, c.all_in_net_pct, c.reasons ?? []);
    return {
      id: c.spread_id,
      asset,
      buy: c.buy_exchange as ExchangeId,
      sell: c.sell_exchange as ExchangeId,
      aes: c.aes_score,
      net_pct: c.all_in_net_pct,
      amount: c.amount_usdt,
      armable: c.armable,
      reason: code,
      why,
    };
  });
}

function legsWhy(e: Midas2BoardEdge): { code?: string; why: string | null } {
  if (e.live_ok) return { why: null };
  if (!e.traj_ok || e.why === "traj") return { code: "aes", why: "traj" };
  if (e.why) return { code: "aes", why: e.why };
  return { code: "aes", why: `need ≥${e.live_need.toFixed(2)}` };
}

/** Legs CORE4 edges → board rows (cutover; not AES v0.9). */
function edgesToBoard(edges: Midas2BoardEdge[]): BoardRow[] {
  return edges.map((e) => {
    const { code, why } = legsWhy(e);
    return {
      id: e.id,
      asset: e.asset,
      buy: e.buy as ExchangeId,
      sell: e.sell as ExchangeId,
      aes: Math.round(e.live_need * 100),
      net_pct: e.nr,
      amount: 0,
      armable: e.live_ok,
      reason: code,
      why,
      tip: `${e.buy}→${e.sell} · ${e.book} · need ${e.live_need.toFixed(2)}`,
    };
  });
}

function emptyVenues(): VenueBalance[] {
  return ORDER.map((id) => ({
    exchange: id,
    label: LABELS[id],
    cash_usdt: 0,
    equity_usdt: 0,
    health: "online" as ExchangeHealth,
    ping_ms: null,
  }));
}

export function OperatorShell(props: {
  accessToken: string;
  onBack: () => void;
}) {
  const token = props.accessToken;
  const [venues, setVenues] = useState<VenueBalance[]>(emptyVenues);
  const [midas2Float, setMidas2Float] = useState<Midas2FloatStatus | null>(
    null,
  );
  const [midas2Kpi, setMidas2Kpi] = useState<Midas2KpiStatus | null>(null);
  const [midas2Risk, setMidas2Risk] = useState<Midas2FloatRiskStatus | null>(
    null,
  );
  const [status, setStatus] = useState<AutopilotStatusView>({
    mode: "off",
    policy: "learning",
    armable_n: 0,
    idle_timeout_min: 120,
    max_concurrent: 2,
    aes_min_score: 48,
    min_net_pct: 0.3,
    require_proven_withdraw: true,
    armed_at: null,
    last_event: "—",
    halt_reason: null,
  });
  const [stats, setStats] = useState<SessionStats>({
    completes: 0,
    armable_hits: 0,
    skip_top: "—",
    pnl_24h: null,
    skip_n: 0,
    skew_pct: null,
    completes_positive_7d: 0,
    skip_by_reason: {},
  });
  const [routes, setRoutes] = useState<RouteSummary>({
    proven: 0,
    usdt_equalize: 0,
    awaiting: 0,
  });
  const [board, setBoard] = useState<BoardRow[]>([]);
  const [whitelist, setWhitelist] = useState<WhitelistPending[]>([]);
  const [rounds, setRounds] = useState<ActiveRound[]>([]);
  const [sheet, setSheet] = useState<SheetId>(null);
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [eqPlan, setEqPlan] = useState<EqualizePlanView | null>(null);
  const [eqProgress, setEqProgress] = useState<EqualizeProgressView | null>(
    null,
  );
  const [eqMessage, setEqMessage] = useState<string | undefined>();

  const observingN = useMemo(
    () => board.filter((r) => r.armable).length,
    [board],
  );

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [st, summary, procs, wl, bals, floatSt, riskSt, kpiSt, edgesSt] =
        await Promise.all([
        fetchAutopilotStatus(token),
        fetchAutopilotSessionSummary(token).catch(() => null),
        fetchAutopilotProcesses(token).catch(() => ({ items: [] as CadProcess[] })),
        fetchWhitelistPending(token).catch(() => ({ items: [] })),
        fetch(`${gatewayHttp()}/api/balances`, {
          headers: { Authorization: `Bearer ${token}` },
          credentials: "include",
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetchMidas2Float(token).catch(() => null),
        fetchMidas2FloatRisk(token).catch(() => null),
        fetchMidas2Kpi(token).catch(() => null),
        fetchMidas2Edges(token).catch(() => null),
      ]);
      setMidas2Float(floatSt);
      setMidas2Risk(riskSt);
      setMidas2Kpi(kpiSt);

      const mode = (st.runtime?.mode ?? st.mode) as AutopilotMode;
      // Legs edges when API exists (cutover). Else AES v0.9 candidates (rollback).
      if (edgesSt) {
        setBoard(edgesToBoard(edgesSt.edges ?? []));
      } else {
        const cands = st.runtime?.candidates ?? [];
        setBoard(candidatesToBoard(cands));
      }
      setStatus({
        mode,
        policy: st.policy === "strict" ? "strict" : "learning",
        armable_n: summary?.armable_n ?? st.runtime?.armable_n ?? 0,
        idle_timeout_min: st.idle_timeout_min,
        max_concurrent: Math.max(
          1,
          Math.min(12, Number(st.max_concurrent) || 2),
        ),
        aes_min_score: st.aes_min_score,
        min_net_pct: st.min_net_pct,
        require_proven_withdraw: true,
        armed_at: st.armed_at ?? st.runtime?.armed_at ?? null,
        last_event:
          summary?.last_event ??
          st.runtime?.candidates?.find((c) => c.armable)?.symbol ??
          "—",
        halt_reason: st.halt?.reason ?? st.runtime?.halt_reason ?? null,
        champion_enabled: st.champion_enabled ?? st.champion?.enabled,
        size_stage: st.size_stage ?? st.champion?.stage ?? "S0",
        regime_name: st.regime?.regime ?? null,
        careful_need: st.champion?.careful_need ?? null,
        risky_need: st.champion?.risky_need ?? null,
      });

      if (summary) {
        setStats({
          completes: summary.completes_session ?? 0,
          armable_hits: summary.armable_n ?? st.runtime?.armable_n ?? 0,
          skip_top: summary.skip_top ?? "—",
          pnl_24h: summary.pnl_24h ?? null,
          skip_n: summary.skip_n ?? 0,
          skew_pct: summary.skew_pct ?? null,
          completes_positive_7d: summary.completes_positive_7d ?? 0,
          skip_by_reason: {
            ...(summary.skip_by_reason as Partial<
              Record<SkipReasonCode, number>
            >),
          },
        });
        setRoutes((r) => ({
          ...r,
          awaiting: summary.skip_by_reason?.proven
            ? Number(summary.skip_by_reason.proven)
            : r.awaiting,
        }));
      } else {
        setStats((s) => ({
          ...s,
          armable_hits: st.runtime?.armable_n ?? 0,
        }));
      }

      setWhitelist(
        (wl.items ?? []).map((i) => ({
          id: i.id,
          add_on: i.add_on as ExchangeId,
          dest: (i.dest ?? i.add_on) as ExchangeId,
          asset: i.asset,
          network: i.network,
          address: i.address,
          tag: i.tag ?? null,
        })),
      );

      setRounds(
        (procs.items ?? []).map((p) => ({
          id: p.id,
          asset:
            p.symbol?.split("/")[0]?.toUpperCase() ??
            p.symbol ??
            "?",
          buy: (p.buy_exchange ?? "okx") as ExchangeId,
          sell: (p.sell_exchange ?? "bybit") as ExchangeId,
          phase: mapPhase(p),
          amount_usdt: p.amount_usdt ?? null,
          started_at: p.created_at ?? null,
        })),
      );

      if (bals?.exchanges) {
        const feedById = new Map(
          (st.exchanges ?? []).map(
            (e) =>
              [
                e.id,
                {
                  health: e.health as ExchangeHealth,
                  ping_ms:
                    e.ping_ms == null || !Number.isFinite(Number(e.ping_ms))
                      ? null
                      : Number(e.ping_ms),
                },
              ] as const,
          ),
        );
        setVenues(
          ORDER.map((id) => {
            const row = bals.exchanges[id] as
              | {
                  equity_usdt?: number;
                  free_usdt?: number;
                  stale?: boolean;
                  assets?: Array<{ asset: string; free: number }>;
                }
              | undefined;
            const usdt = row?.assets?.find(
              (a) => a.asset.toUpperCase() === "USDT",
            );
            const fromAsset = Number(usdt?.free);
            const cash =
              Number.isFinite(fromAsset) && fromAsset > 0
                ? fromAsset
                : Number(row?.free_usdt) || 0;
            const feed = feedById.get(id);
            const health: ExchangeHealth =
              feed?.health === "online"
                ? "online"
                : feed?.health === "degraded"
                  ? "degraded"
                  : "down";
            return {
              exchange: id,
              label: LABELS[id],
              cash_usdt: cash,
              equity_usdt: Number(row?.equity_usdt) || 0,
              health,
              ping_ms: feed?.ping_ms ?? null,
            };
          }),
        );
      }
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [token]);

  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    if (status.mode !== "armed") return;
    const id = window.setInterval(() => {
      void sendAutopilotHeartbeat(token);
    }, 20_000);
    void sendAutopilotHeartbeat(token);
    return () => window.clearInterval(id);
  }, [status.mode, token]);

  const applyMode = useCallback(
    async (mode: AutopilotMode) => {
      setBusy(true);
      try {
        await setAutopilotMode(token, { mode });
        await refresh();
        setNote(null);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        try {
          const j = JSON.parse(msg) as {
            message?: string;
            error?: string;
          };
          setPreflightError(j.message ?? j.error ?? msg);
          setConfirmArmed(true);
        } catch {
          setPreflightError(msg.slice(0, 240));
          setConfirmArmed(true);
        }
      } finally {
        setBusy(false);
      }
    },
    [token, refresh],
  );

  const tryArm = useCallback(async () => {
    setBusy(true);
    try {
      const pf = await fetchAutopilotPreflight(token);
      const block = pf.checks.find((c) => !c.ok && c.severity === "block");
      if (block) {
        setPreflightError(`${block.title}: ${block.detail}`);
        return;
      }
      setPreflightError(null);
      await setAutopilotMode(token, { mode: "armed" });
      setConfirmArmed(false);
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setPreflightError(msg.slice(0, 240));
    } finally {
      setBusy(false);
    }
  }, [token, refresh]);

  const onPowerClick = useCallback(() => {
    if (busy) return;
    if (status.mode === "off") {
      void applyMode("advise");
      return;
    }
    if (status.mode === "advise") {
      setPreflightError(null);
      setConfirmArmed(true);
      return;
    }
    if (status.mode === "armed" || status.mode === "halt") {
      void applyMode("off");
    }
  }, [busy, status.mode, applyMode]);

  const onConcurrentStep = useCallback(
    async (dir: -1 | 1) => {
      const next = Math.min(12, Math.max(1, status.max_concurrent + dir));
      if (next === status.max_concurrent) return;
      setBusy(true);
      try {
        await setAutopilotMode(token, { max_concurrent: next });
        await refresh();
      } catch (e) {
        setNote(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [status.max_concurrent, token, refresh],
  );

  const onAesStep = useCallback(
    async (dir: -1 | 1) => {
      const lo = status.policy === "learning" ? 35 : 50;
      const hi = status.policy === "learning" ? 60 : 90;
      const next = Math.min(hi, Math.max(lo, status.aes_min_score + dir));
      if (next === status.aes_min_score) return;
      setBusy(true);
      try {
        await setAutopilotMode(token, { aes_min_score: next });
        await refresh();
      } catch (e) {
        setNote(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [status.aes_min_score, status.policy, token, refresh],
  );

  const liveNetByAsset = useMemo(() => {
    const m: Record<string, number> = {};
    for (const r of board) {
      if (m[r.asset] == null || Math.abs(r.net_pct) > Math.abs(m[r.asset]!)) {
        m[r.asset] = r.net_pct;
      }
    }
    return m;
  }, [board]);

  const applyEqualizeResult = useCallback(
    (r: {
      plan?: EqualizePlanView | null;
      progress?: EqualizeProgressView;
      message?: string;
    }) => {
      if (r.plan !== undefined) setEqPlan(r.plan);
      if (r.progress) setEqProgress(r.progress);
      else if (r.plan) {
        const legs = r.plan.legs;
        const done = legs.filter((l) => l.status === "credited").length;
        const failed = legs.filter((l) => l.status === "failed").length;
        const waiting = legs.filter(
          (l) =>
            l.status === "sent" ||
            l.status === "planned" ||
            l.status === "shadow",
        ).length;
        const feeEst = legs.reduce((s, l) => s + (l.fee_usdt ?? 0), 0);
        const feeSpent = legs
          .filter((l) => l.status === "sent" || l.status === "credited")
          .reduce((s, l) => s + (l.fee_usdt ?? 0), 0);
        setEqProgress({
          total: legs.length,
          done,
          failed,
          waiting,
          fee_spent_usdt: Math.round(feeSpent * 1000) / 1000,
          fee_est_usdt: Math.round(feeEst * 1000) / 1000,
        });
      }
      setEqMessage(r.message);
    },
    [],
  );

  const onEqualizeRefresh = useCallback(async () => {
    try {
      const r = await fetchAutopilotEqualize(token);
      applyEqualizeResult(r);
      if (r.message) setNote(r.message);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [token, applyEqualizeResult]);

  const onEqualize = useCallback(async () => {
    setBusy(true);
    try {
      const r = await postAutopilotEqualize(token, false);
      applyEqualizeResult(r);
      setNote(r.message ?? "выравнивание · план готов");
      setSheet("settings");
      await refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [token, refresh, applyEqualizeResult]);

  const onEqualizeLive = useCallback(async () => {
    const ok = window.confirm(
      "Отправить USDT live по плану?\nТолько ноги с proven whitelist.\nАдрес = deposit dest с API биржи.",
    );
    if (!ok) return;
    setBusy(true);
    try {
      const r = await postAutopilotEqualize(token, true);
      applyEqualizeResult(r);
      setNote(r.message ?? "equalize live");
      setSheet("settings");
      await refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [token, refresh, applyEqualizeResult]);

  /** On Settings open: pull live USDT deposit addresses into Белый список. */
  useEffect(() => {
    if (sheet !== "settings") return;
    let cancelled = false;
    void (async () => {
      try {
        const r = await refreshWhitelistPending(token);
        if (cancelled) return;
        setWhitelist(
          (r.items ?? []).map((i) => ({
            id: i.id,
            add_on: i.add_on as ExchangeId,
            dest: (i.dest ?? i.add_on) as ExchangeId,
            asset: i.asset,
            network: i.network,
            address: i.address,
            tag: i.tag ?? null,
          })),
        );
        const failN = r.failed?.length ?? 0;
        if ((r.seeded ?? 0) > 0 || failN > 0) {
          setNote(
            `адреса WL · ${r.seeded ?? 0} к добавлению` +
              (failN > 0 ? ` · ${failN} не удалось` : ""),
          );
        }
      } catch (e) {
        if (!cancelled) {
          setNote(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sheet, token]);

  useEffect(() => {
    if (sheet !== "settings") return;
    if (!eqPlan) {
      void onEqualizeRefresh();
      return;
    }
    const liveWait = eqPlan.legs.some(
      (l) => l.status === "sent" || l.status === "planned",
    );
    if (!liveWait) return;
    const t = window.setInterval(() => {
      void onEqualizeRefresh();
    }, 15_000);
    return () => window.clearInterval(t);
  }, [sheet, eqPlan, onEqualizeRefresh]);

  const onClearHalt = useCallback(async () => {
    setBusy(true);
    try {
      const r = await clearAutopilotHalt(token);
      setNote(
        r.previous_reason
          ? `авария сброшена · было: ${r.previous_reason}`
          : "авария сброшена · можно Arm",
      );
      await refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [token, refresh]);

  const onLiquidateAlts = useCallback(async () => {
    setBusy(true);
    try {
      const r = await liquidateAutopilotAlts(token, 0.5);
      setNote(r.message);
      await refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [token, refresh]);

  const onWhitelistAdded = useCallback(
    async (id: string) => {
      try {
        await markWhitelistAdded(token, id);
        setWhitelist((list) => list.filter((w) => w.id !== id));
        setNote("белый список · отмечено");
        await refresh();
      } catch (e) {
        setNote(e instanceof Error ? e.message : String(e));
      }
    },
    [token, refresh],
  );

  const onWhitelistAddedBatch = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      try {
        const { ok, failed } = await markWhitelistAddedBatch(token, ids);
        if (ok.length > 0) {
          const done = new Set(ok);
          setWhitelist((list) => list.filter((w) => !done.has(w.id)));
        }
        setNote(
          failed.length === 0
            ? `белый список · готово ${ok.length}`
            : `белый список · ${ok.length} ок, ${failed.length} ошибка`,
        );
        await refresh();
      } catch (e) {
        setNote(e instanceof Error ? e.message : String(e));
      }
    },
    [token, refresh],
  );

  return (
    <div className="operator-shell-host">
      <AmbientField mode={status.mode} />
      <div className="app">
        <header className="top">
          <button type="button" className="chip" onClick={props.onBack}>
            ← Рынок
          </button>
          <div className="top-event" title="последнее событие">
            {status.last_event && status.last_event !== "—" ? (
              <>
                <span className="top-event-k">событие</span>
                <span className="top-event-v">{status.last_event}</span>
              </>
            ) : (
              <span className="top-event-v is-muted">нет событий</span>
            )}
          </div>
        </header>

        <main className="main">
          <PowerControl
            mode={status.mode}
            observingN={observingN}
            onToggle={onPowerClick}
            onObservingClick={() =>
              setSheet((s) => (s === "observe" ? null : "observe"))
            }
          />
        </main>

        <RoundsStrip
          rounds={rounds}
          liveNetByAsset={liveNetByAsset}
          now={now}
        />
        <BalanceGrid venues={venues} floatStatus={midas2Float} />
        <Dock
          active={sheet}
          settingsBadge={whitelist.length}
          onOpen={(id) => setSheet((s) => (s === id ? null : id))}
        />

        {note ? <p className="banner">{note}</p> : null}

        <Sheet
          id={sheet}
          status={status}
          stats={stats}
          routes={routes}
          board={board}
          whitelist={whitelist}
          floatStatus={midas2Float}
          floatRisk={midas2Risk}
          kpi={midas2Kpi}
          onClose={() => setSheet(null)}
          onConcurrentStep={(d) => void onConcurrentStep(d)}
          onAesStep={(d) => void onAesStep(d)}
          onEqualize={() => void onEqualize()}
          onClearHalt={() => void onClearHalt()}
          onLiquidateAlts={() => void onLiquidateAlts()}
          onWhitelistAdded={(id) => void onWhitelistAdded(id)}
          onWhitelistAddedBatch={(ids) => void onWhitelistAddedBatch(ids)}
          equalizePlan={eqPlan}
          equalizeProgress={eqProgress}
          equalizeMessage={eqMessage}
          equalizeBusy={busy}
          onEqualizeRefresh={() => void onEqualizeRefresh()}
          onEqualizeLive={() => void onEqualizeLive()}
        />

        <ConfirmArmed
          open={confirmArmed}
          idleMin={status.idle_timeout_min}
          error={preflightError}
          onConfirm={() => void tryArm()}
          onStay={() => {
            setConfirmArmed(false);
            setPreflightError(null);
          }}
          onOff={() => {
            setConfirmArmed(false);
            setPreflightError(null);
            void applyMode("off");
          }}
          onClearError={() => setPreflightError(null)}
        />
      </div>
    </div>
  );
}
