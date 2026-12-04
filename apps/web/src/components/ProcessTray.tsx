import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { abortRound } from "../lib/roundsApi";
import {
  cancelAutopilotVeto,
  dismissAutopilotProcess,
  fetchAutopilotProcesses,
  startAutopilotVetoNow,
  type CadProcess,
} from "../lib/autopilotApi";
import { coinIconUrl, EXCHANGE_SHORT } from "../lib/assetIcons";

type Props = {
  accessToken: string;
  onOpenTrade?: (tradeId: string) => void;
};

const GUIDED_STEPS = [
  "buying",
  "buy_filled",
  "awaiting_withdraw_confirm",
  "withdrawing",
  "awaiting_deposit",
  "selling",
  "sell_filled",
  "equalizing",
  "completed",
] as const;

const STEP_RU: Record<string, string> = {
  veto_pending: "Отмена",
  buying: "Покупка",
  buy_filled: "Куплено",
  awaiting_withdraw_confirm: "Вывод",
  withdrawing: "Вывод",
  awaiting_deposit: "Депозит",
  selling: "Продажа",
  sell_filled: "Продано",
  equalizing: "Выравнивание",
  completed: "Готово",
  aborted: "Остановлен",
  aborted_unwound: "Развёрнут",
  needs_attention: "Внимание",
  aborting: "Остановка…",
  failed: "Ошибка",
  abandoned: "Отменён",
};

function phaseLabel(p: CadProcess): string {
  if (p.kind === "veto_pending") {
    const left = Math.max(
      0,
      Math.ceil(((p.veto_deadline_at ?? 0) - Date.now()) / 1000),
    );
    return `${left}с`;
  }
  const phase = p.panel?.phase ?? p.state;
  return STEP_RU[phase] ?? phase;
}

function assetBase(p: CadProcess): string {
  return p.symbol.split("/")[0] ?? p.symbol;
}

function exShort(ex: string): string {
  return EXCHANGE_SHORT[ex] ?? ex.slice(0, 3);
}

function stepIndex(phase: string | null | undefined): number {
  if (!phase) return 0;
  if (phase.includes("abort") || phase === "needs_attention" || phase === "failed") {
    return -1;
  }
  const i = GUIDED_STEPS.indexOf(phase as (typeof GUIDED_STEPS)[number]);
  return i >= 0 ? i : 0;
}

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}ч ${m % 60}м`;
  }
  return m > 0 ? `${m}м ${r.toString().padStart(2, "0")}с` : `${r}с`;
}

function TabCoin({ base }: { base: string }) {
  const [failed, setFailed] = useState(false);
  const url = coinIconUrl(base);
  if (!url || failed) {
    return (
      <span className="process-tab-coin-fallback" aria-hidden>
        {base.slice(0, 1)}
      </span>
    );
  }
  return (
    <img
      className="process-tab-coin"
      src={url}
      alt=""
      width={16}
      height={16}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

type AssetGroup = { asset: string; items: CadProcess[] };

export function ProcessTray({ accessToken, onOpenTrade }: Props) {
  const [items, setItems] = useState<CadProcess[]>([]);
  const [openAsset, setOpenAsset] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [, setTick] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const data = await fetchAutopilotProcesses(accessToken);
      setItems(data.items);
      setErr(null);
      setOpenAsset((asset) => {
        if (!asset) return null;
        return data.items.some((p) => assetBase(p) === asset) ? asset : null;
      });
      setFocusId((id) => {
        if (!id) return null;
        return data.items.some((p) => p.id === id) ? id : null;
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [accessToken]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 2_000);
    const tick = setInterval(() => setTick((n) => n + 1), 500);
    return () => {
      clearInterval(t);
      clearInterval(tick);
    };
  }, [refresh]);

  const groups = useMemo(() => {
    const map = new Map<string, CadProcess[]>();
    for (const p of items) {
      const a = assetBase(p);
      const list = map.get(a) ?? [];
      list.push(p);
      map.set(a, list);
    }
    const out: AssetGroup[] = [];
    for (const [asset, list] of map) out.push({ asset, items: list });
    return out;
  }, [items]);

  const group = groups.find((g) => g.asset === openAsset) ?? null;
  const open =
    (focusId && group?.items.find((p) => p.id === focusId)) ||
    group?.items[0] ||
    null;

  async function stopProcess(p: CadProcess, e?: MouseEvent) {
    e?.stopPropagation();
    e?.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      if (p.kind === "veto_pending") {
        await cancelAutopilotVeto(accessToken, p.id);
      } else {
        if (p.trade_id) {
          try {
            await abortRound(p.trade_id, accessToken);
          } catch {
            /* already ended / not abortable — still dismiss tab */
          }
        }
        try {
          await dismissAutopilotProcess(accessToken, p.id);
        } catch {
          /* prune may have already removed it */
        }
      }
      if (focusId === p.id) setFocusId(null);
      await refresh();
    } catch (err) {
      setErr(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!items.length && !open) return null;

  const phase = open?.panel?.phase ?? open?.state ?? null;
  const activeStep = open ? stepIndex(phase) : 0;

  return (
    <>
      <div className="process-tabs" role="tablist" aria-label="Круги">
        {groups.map((g) => {
          const selected = openAsset === g.asset;
          const primary = g.items[0]!;
          return (
            <div
              key={g.asset}
              role="tab"
              aria-selected={selected}
              tabIndex={0}
              className={`process-tab kind-${primary.kind}${selected ? " is-active" : ""}`}
              onClick={() => {
                setOpenAsset(g.asset);
                setFocusId(g.items[0]?.id ?? null);
              }}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" || ev.key === " ") {
                  ev.preventDefault();
                  setOpenAsset(g.asset);
                  setFocusId(g.items[0]?.id ?? null);
                }
              }}
            >
              <span className="process-tab-row">
                <TabCoin base={g.asset} />
                <span className="process-tab-title">{g.asset}</span>
                {g.items.length > 1 ? (
                  <span className="process-tab-count">{g.items.length}</span>
                ) : (
                  <span className="process-tab-phase">{phaseLabel(primary)}</span>
                )}
              </span>
              <button
                type="button"
                className="process-tab-x"
                title={
                  primary.kind === "veto_pending"
                    ? "Отменить автозапуск"
                    : "Закрыть вкладку"
                }
                aria-label="Закрыть"
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  if (g.items.length === 1) {
                    void stopProcess(primary, e);
                  } else {
                    setOpenAsset(g.asset);
                    setFocusId(primary.id);
                  }
                }}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>

      {open && group ? (
        <div
          className="process-modal-backdrop"
          role="presentation"
          onClick={() => {
            setOpenAsset(null);
            setFocusId(null);
          }}
        >
          <div
            className="process-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`${group.asset} процесс`}
            onClick={(e) => e.stopPropagation()}
          >
            <header className="process-modal-head">
              <div>
                <strong>{group.asset}</strong>
                <p className="process-modal-sub">
                  {exShort(open.buy_exchange)}→{exShort(open.sell_exchange)} · $
                  {open.amount_usdt.toFixed(0)}
                  {open.created_at
                    ? ` · ${fmtElapsed(Date.now() - open.created_at)}`
                    : ""}
                  {open.panel?.pnl_running != null
                    ? ` · сейчас ${open.panel.pnl_running.toFixed(2)} $`
                    : ""}
                </p>
              </div>
              <button
                type="button"
                className="process-modal-close"
                aria-label="Закрыть"
                onClick={() => {
                  setOpenAsset(null);
                  setFocusId(null);
                }}
              >
                ×
              </button>
            </header>

            {group.items.length > 1 ? (
              <div className="process-round-switch" role="tablist">
                {group.items.map((p, i) => (
                  <button
                    key={p.id}
                    type="button"
                    className={p.id === open.id ? "is-on" : undefined}
                    onClick={() => setFocusId(p.id)}
                  >
                    {exShort(p.buy_exchange)}→{exShort(p.sell_exchange)}
                    <em>{i + 1}</em>
                  </button>
                ))}
              </div>
            ) : null}

            {open.kind === "veto_pending" ? (
              <p className="process-modal-phase">
                {Math.max(0, (open.veto_deadline_at ?? 0) - Date.now()) <= 0
                  ? "Старт сразу — Abort, если ещё видно"
                  : `Автозапуск через ${phaseLabel(open)} — отмените или стартуйте сейчас`}
              </p>
            ) : (
              <ol className="process-steps" aria-label="Этапы круга">
                {GUIDED_STEPS.filter((s) => s !== "completed").map((s, i) => {
                  const done = activeStep > i;
                  const cur = activeStep === i;
                  const bad = activeStep < 0;
                  return (
                    <li
                      key={s}
                      className={
                        bad
                          ? "is-bad"
                          : cur
                            ? "is-current"
                            : done
                              ? "is-done"
                              : undefined
                      }
                    >
                      {STEP_RU[s] ?? s}
                    </li>
                  );
                })}
              </ol>
            )}

            <p className="process-modal-phase">
              {open.panel?.last_event ?? phaseLabel(open)}
              {phase ? ` · ${STEP_RU[phase] ?? phase}` : ""}
            </p>

            {open.panel?.blockers?.length ? (
              <p className="process-err">{open.panel.blockers.join(" · ")}</p>
            ) : null}

            {err ? <p className="process-err">{err}</p> : null}

            <div className="process-actions">
              {open.kind === "veto_pending" ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void stopProcess(open)}
                  >
                    Отменить
                  </button>
                  <button
                    type="button"
                    className="is-primary"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      void startAutopilotVetoNow(accessToken, open.id)
                        .then((r) => {
                          if (r.trade_id) onOpenTrade?.(r.trade_id);
                          return refresh();
                        })
                        .catch((e) =>
                          setErr(e instanceof Error ? e.message : String(e)),
                        )
                        .finally(() => setBusy(false));
                    }}
                  >
                    Старт сейчас
                  </button>
                </>
              ) : null}
              {open.trade_id &&
              (open.kind === "guided_round" || open.kind === "aborting") ? (
                <button
                  type="button"
                  className="is-danger"
                  disabled={busy}
                  onClick={() => void stopProcess(open)}
                >
                  Стоп
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
