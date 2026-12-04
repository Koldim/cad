import { useEffect, useState } from "react";
import {
  fetchAutopilotPreflight,
  fetchAutopilotStatus,
  sendAutopilotHeartbeat,
  setAutopilotMode,
  setMidas2Live,
  type AutopilotMode,
  type AutopilotPolicy,
  type AutopilotPreflight,
  type AutopilotStatus,
} from "../lib/autopilotApi";

const MODE_CYCLE_V09: AutopilotMode[] = ["off", "advise", "armed"];
const MODE_CYCLE_M2: AutopilotMode[] = ["off", "armed"];

type ModeUi = {
  label: string;
  short: string;
  tip: string;
};

const MODE_UI_V09: Record<AutopilotMode, ModeUi> = {
  off: {
    label: "Выкл",
    short: "Выкл",
    tip: "Автопилот выключен. Сделки запускаете только сами.",
  },
  advise: {
    label: "Советы",
    short: "Советы",
    tip: "Показывает лучшие сделки на доске. Запуск — только вручную.",
  },
  armed: {
    label: "Авто",
    short: "Авто",
    tip: "Сам предлагает старт. Есть ~2 секунды, чтобы отменить.",
  },
  halt: {
    label: "Стоп",
    short: "Стоп",
    tip: "Остановлен после убыточной сделки. Нажмите «Продолжить».",
  },
};

const MODE_UI_M2: Record<AutopilotMode, ModeUi> = {
  off: {
    label: "Выкл",
    short: "Выкл",
    tip: "Legs 2.0 выключены — dual-leg не стреляет. Shadow/float-risk продолжают.",
  },
  advise: {
    label: "Выкл",
    short: "Выкл",
    tip: "Нет режима «слушает» — только Выкл / Авто.",
  },
  armed: {
    label: "Авто",
    short: "Авто",
    tip: "Legs 2.0 ON — dual IOC/market при edge. Вкладка не нужна.",
  },
  halt: {
    label: "Стоп",
    short: "Стоп",
    tip: "v0.9 Halt. Для Legs 2.0 смотрите Halt 2.0 в Настройках.",
  },
};

type Props = {
  accessToken: string;
};

/** FAB: under cutover = Legs 2.0 rubrik (Выкл/Авто); else legacy v0.9. */
export function AutopilotFab({ accessToken }: Props) {
  const [status, setStatus] = useState<AutopilotStatus | null>(null);
  const [preflight, setPreflight] = useState<AutopilotPreflight | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function refresh() {
    try {
      const s = await fetchAutopilotStatus(accessToken);
      setStatus(s);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 15_000);
    const hb = setInterval(() => {
      void sendAutopilotHeartbeat(accessToken).catch(() => {});
    }, 30_000);
    void sendAutopilotHeartbeat(accessToken).catch(() => {});
    return () => {
      clearInterval(t);
      clearInterval(hb);
    };
  }, [accessToken]);

  const cutover = status?.midas2?.cutover === true;
  const legsLive =
    status?.midas2?.live === true && status?.midas2?.spot_execute === true;
  const modeRaw = status?.mode ?? "off";
  /** Display mode under cutover follows Legs flags, not stale advise. */
  const mode: AutopilotMode = cutover
    ? status?.midas2?.halt
      ? "halt"
      : legsLive
        ? "armed"
        : "off"
    : modeRaw;
  const MODE_UI = cutover ? MODE_UI_M2 : MODE_UI_V09;
  const MODE_CYCLE = cutover ? MODE_CYCLE_M2 : MODE_CYCLE_V09;
  const armable = status?.runtime?.armable_n ?? 0;
  const ui = MODE_UI[mode];
  const policy: AutopilotPolicy =
    status?.policy === "strict" ? "strict" : "learning";

  async function runPreflight() {
    setBusy(true);
    setErr(null);
    try {
      const p = await fetchAutopilotPreflight(accessToken);
      setPreflight(p);
      if (p.blocked) {
        setErr("Проверка: есть block-пункты ниже.");
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function applyMode(next: AutopilotMode) {
    setBusy(true);
    setErr(null);
    try {
      if (cutover) {
        if (next === "advise") next = "off";
        if (next === "halt") {
          setErr("Halt 2.0 — из Настроек / ops, не из FAB.");
          return;
        }
        await setMidas2Live(accessToken, next === "armed");
      } else {
        if (next === "armed") {
          const p = await fetchAutopilotPreflight(accessToken);
          setPreflight(p);
          if (p.blocked) {
            setErr("Проверка не пройдена — Авто не включён.");
            return;
          }
        }
        await setAutopilotMode(accessToken, { mode: next });
      }
      await refresh();
      if (next !== "armed") setOpen(false);
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      try {
        const j = JSON.parse(raw) as {
          message?: string;
          preflight?: AutopilotPreflight;
        };
        if (j.preflight) setPreflight(j.preflight);
        setErr(j.message ?? raw);
      } catch {
        setErr(raw);
      }
    } finally {
      setBusy(false);
    }
  }

  async function applyPolicy(next: AutopilotPolicy) {
    setBusy(true);
    setErr(null);
    try {
      await setAutopilotMode(accessToken, { policy: next });
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const hint = cutover
    ? legsLive
      ? `Legs ON · ${status?.midas2?.legs_ioc ? "IOC" : "market"} · shadow ${status?.midas2?.shadow ? "on" : "off"}`
      : "Legs OFF · dual-leg не стреляет. Shadow/KPI и float-risk работают."
    : mode === "halt"
      ? "Автопилот на паузе."
      : mode === "armed"
        ? armable > 0
          ? `Готово к автозапуску: ${armable}.`
          : "Ищет сделки."
        : mode === "advise"
          ? "Слушает рынок. Круг — руками."
          : null;

  const candidates = status?.runtime?.candidates?.slice(0, 5) ?? [];

  return (
    <div className={`ap-fab-wrap ap-mode-${mode === "advise" ? "off" : mode}`}>
      {open ? (
        <div className="ap-fab-panel" role="dialog" aria-label="Автопилот">
          <header className="ap-fab-head">
            <strong>{cutover ? "MIDAS 2.0" : "Автопилот"}</strong>
            {hint ? <p className="ap-fab-hint">{hint}</p> : null}
          </header>

          {!cutover && mode === "halt" ? (
            <div className="ap-fab-halt">
              <p>
                Причина:{" "}
                {status?.halt?.reason ??
                  status?.runtime?.halt_reason ??
                  "не указана"}
              </p>
              <button
                type="button"
                className="ap-fab-halt-btn"
                disabled={busy}
                onClick={() => void applyMode("advise")}
              >
                Продолжить
              </button>
            </div>
          ) : null}

          <div className="ap-fab-modes" role="group" aria-label="Режим">
            {MODE_CYCLE.map((m) => (
              <button
                key={m}
                type="button"
                className={mode === m ? "is-on" : undefined}
                disabled={busy || (!cutover && mode === "halt")}
                title={MODE_UI[m].tip}
                onClick={() => void applyMode(m)}
              >
                {MODE_UI[m].label}
              </button>
            ))}
          </div>

          {cutover ? (
            <p className="ap-fab-hint muted">
              Выкл = тишина Legs. Авто = стреляем dual-leg при edge. Отдельного
              «слушает» нет — shadow всегда в KPI.
            </p>
          ) : (
            <>
              <div className="ap-fab-preflight">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runPreflight()}
                >
                  Проверка до Авто
                </button>
                {preflight ? (
                  <ul className="ap-fab-preflight-list">
                    {preflight.checks.map((c) => (
                      <li
                        key={c.id}
                        className={
                          c.ok
                            ? "is-ok"
                            : c.severity === "block"
                              ? "is-block"
                              : "is-warn"
                        }
                        title={[c.detail, c.fix].filter(Boolean).join(" · ")}
                      >
                        <span aria-hidden>
                          {c.ok ? "✓" : c.severity === "block" ? "✕" : "!"}
                        </span>{" "}
                        {c.title}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
              <div className="ap-fab-policy" role="group" aria-label="Политика">
                <button
                  type="button"
                  className={policy === "learning" ? "is-on" : undefined}
                  disabled={busy}
                  onClick={() => void applyPolicy("learning")}
                >
                  Обучение
                </button>
                <button
                  type="button"
                  className={policy === "strict" ? "is-on" : undefined}
                  disabled={busy}
                  onClick={() => void applyPolicy("strict")}
                >
                  Строгий
                </button>
              </div>
              <div className="ap-fab-cands-wrap">
                <div className="ap-fab-cands-title">Сейчас на примете</div>
                {candidates.length ? (
                  <ul className="ap-fab-cands">
                    {candidates.map((c) => (
                      <li key={c.spread_id}>
                        <div className="ap-fab-cand-main">
                          <span className="ap-fab-cand-sym">
                            {c.symbol.split("/")[0]}
                          </span>
                          <span className="ap-fab-cand-route">
                            {c.buy_exchange} → {c.sell_exchange}
                          </span>
                        </div>
                        <div className="ap-fab-cand-meta">
                          <span
                            className={
                              c.armable ? "ap-fab-pill is-ok" : "ap-fab-pill"
                            }
                          >
                            {c.armable ? "можно брать" : "только смотреть"}
                          </span>
                          <span>
                            {c.all_in_net_pct >= 0 ? "+" : ""}
                            {c.all_in_net_pct.toFixed(2)}%
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="ap-fab-hint muted">Пока пусто.</p>
                )}
              </div>
            </>
          )}

          {err ? <p className="ap-fab-err">{err}</p> : null}
        </div>
      ) : null}

      <div className="ap-fab-bar">
        <button
          type="button"
          className="ap-fab"
          title={`${cutover ? "MIDAS 2.0" : "Автопилот"}: ${ui.label}. ${ui.tip}`}
          aria-expanded={open}
          aria-label={`${cutover ? "MIDAS 2.0" : "Автопилот"}, режим ${ui.label}`}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="ap-fab-icon" aria-hidden>
            ⌬
          </span>
          <span className="ap-fab-label">{ui.short}</span>
          {!cutover && mode !== "off" && armable > 0 ? (
            <span className="ap-fab-badge">{armable}</span>
          ) : null}
        </button>
      </div>
    </div>
  );
}
