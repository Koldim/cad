import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  EXCHANGE_IDS,
  GUIDED_PNL_BASIS_RU,
  computeGuidedPnl,
  formatSuggestedAmount,
  type BalancesAggregate,
  type ExchangeId,
  type ExecutedTrade,
  type PnlSummary,
  type RoundPreview,
  type SpreadRow,
} from "@cad/shared";
import { fmtPct, fmtPrice, formatNetPct } from "../lib/format";
import { EXCHANGE_RU, MARKER_RU } from "../lib/i18n-ru";
import { primaryMarker } from "../lib/markers";
import {
  AGE_BAND_RU,
  fmtAboveThresholdShort,
  type ThresholdEpisode,
} from "../lib/thresholdEpisode";
import {
  abortRound,
  confirmEqualize,
  confirmWithdraw,
  previewRound,
  skipEqualize,
  startRound,
  type RebalanceInput,
} from "../lib/roundsApi";

type WizardStep = "amount" | "rebalance" | "confirm" | "running" | "done";
type RebalanceChoice = "equal" | ExchangeId;
type Dir = "forward" | "back";

function usdt(n: number): string {
  return fmtPrice(n).trim();
}

function AmountInput({
  value,
  onChange,
  autoFocus,
}: {
  value: string;
  onChange: (next: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <input
      className="mono grw-amount-input"
      type="text"
      inputMode="decimal"
      autoComplete="off"
      autoFocus={autoFocus}
      placeholder="0"
      value={value}
      onChange={(e) => {
        const raw = e.target.value.replace(",", ".");
        if (raw === "" || /^\d*\.?\d*$/.test(raw)) onChange(raw);
      }}
      onBlur={() => {
        if (value === "" || value === ".") return;
        const n = Number(value);
        if (Number.isFinite(n)) onChange(String(n));
      }}
    />
  );
}

function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) {
    return `${h}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function GuidedRoundWizard({
  spread,
  spreadLive = true,
  episode,
  balances,
  accessToken,
  liveTrade,
  onClose,
  onOpenDetail,
  onStarted,
  onTradeUpdated,
  onEnded,
  smokeMaxUsdt = 50,
}: {
  /** Live (or last-known) spread — parent should push WS updates. */
  spread: SpreadRow;
  /** false = связка пропала с доски / ниже фильтра */
  spreadLive?: boolean;
  episode?: ThresholdEpisode;
  balances: BalancesAggregate;
  accessToken?: string | null;
  /** Soft smoke cap for amount chips (Admin smoke_max). */
  smokeMaxUsdt?: number;
  /** Active guided trade synced from WS (while running). */
  liveTrade?: ExecutedTrade | null;
  onClose: () => void;
  onOpenDetail?: () => void;
  onStarted: (trade: ExecutedTrade) => void;
  onTradeUpdated?: (trade: ExecutedTrade) => void;
  onEnded?: (trade: ExecutedTrade, pnl?: PnlSummary) => void;
}) {
  const [step, setStep] = useState<WizardStep>("amount");
  const [dir, setDir] = useState<Dir>("forward");
  const [animKey, setAnimKey] = useState(0);
  const [amountText, setAmountText] = useState("50");
  const [preview, setPreview] = useState<RoundPreview | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** User edited amount — do not overwrite with server suggestion. */
  const amountTouchedRef = useRef(false);
  /** Applied suggested_amount once per wizard open. */
  const suggestedAppliedRef = useRef(false);
  /** Show loss acknowledgement UI */
  const [lossGate, setLossGate] = useState(false);
  /** User ticked “I accept loss” */
  const [lossConfirm, setLossConfirm] = useState(false);
  /** Extra confirm when unwind loss estimate exceeds limit */
  const [unwindConfirm, setUnwindConfirm] = useState(false);
  const [rebalanceChoice, setRebalanceChoice] =
    useState<RebalanceChoice>("equal");
  const [trade, setTrade] = useState<ExecutedTrade | null>(null);
  const [now, setNow] = useState(Date.now());

  const amount =
    amountText === "" || amountText === "." ? NaN : Number(amountText);
  const amountOk = Number.isFinite(amount) && amount > 0;

  const buyName = EXCHANGE_RU[spread.buy_exchange] ?? spread.buy_exchange;
  const sellName = EXCHANGE_RU[spread.sell_exchange] ?? spread.sell_exchange;
  const asset = spread.symbol.split("/")[0] ?? spread.symbol;
  const networkLabel =
    preview?.network_label ?? spread.transfer?.network_label ?? "—";
  const marker = primaryMarker(spread.markers);
  const routeOk = spread.transfer?.ok === true;
  const blockedMarkers = spread.markers.some((m) =>
    [
      "BLOCK",
      "WITHDRAW_CLOSED",
      "DEPOSIT_CLOSED",
      "NO_ROUTE",
      "FEE_HIGH",
      "BELOW_MIN_WD",
      "INSUFFICIENT",
    ].includes(m),
  );
  const spreadUnusable = !spreadLive || !routeOk || blockedMarkers;

  const active = liveTrade ?? trade;
  const isRunning =
    active?.status === "in_progress" && active.kind === "guided";
  const isTerminal =
    !!active &&
    (active.status !== "in_progress" ||
      active.guided_state === "completed" ||
      active.guided_state === "aborted" ||
      active.guided_state === "aborted_unwound" ||
      active.guided_state === "failed" ||
      active.guided_state === "failed_unwound");
  const pnlView = useMemo(() => {
    if (!active) return null;
    const fromLegs = active.legs?.pnl;
    if (
      fromLegs &&
      (fromLegs.basis != null ||
        fromLegs.running_usdt != null ||
        fromLegs.net_usdt != null ||
        fromLegs.expected_usdt != null)
    ) {
      return fromLegs;
    }
    return computeGuidedPnl(active);
  }, [active]);

  /** Fingerprint of live market inputs → refresh preview when board ticks. */
  const liveKeyRaw = [
    spread.id,
    spread.net_pct.toFixed(4),
    spread.buy_vwap.toFixed(6),
    spread.sell_vwap.toFixed(6),
    String(spread.withdraw_fee_usdt ?? ""),
    spread.transfer?.network ?? "",
    spread.transfer?.ok ? "1" : "0",
    spread.markers.join(","),
    balances.taken_at,
  ].join("|");
  /** Throttle board ticks so preview/loading don't disable the primary CTA every ~200ms. */
  const liveKeyRef = useRef(liveKeyRaw);
  const [liveKey, setLiveKey] = useState(liveKeyRaw);
  useEffect(() => {
    if (liveKeyRaw === liveKeyRef.current) return;
    const t = window.setTimeout(() => {
      liveKeyRef.current = liveKeyRaw;
      setLiveKey(liveKeyRaw);
    }, 1500);
    return () => window.clearTimeout(t);
  }, [liveKeyRaw]);

  useEffect(() => {
    if (!isRunning) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [isRunning]);

  useEffect(() => {
    if (liveTrade && liveTrade.kind === "guided") {
      setTrade(liveTrade);
      if (liveTrade.status === "in_progress") {
        setStep((s) => (s === "running" || s === "done" ? s : "running"));
        return;
      }
      // Completed / abandoned / failed — show summary, do not leave on «Остановить».
      setStep((s) => (s === "running" ? "done" : s));
      return;
    }
    // Active trade cleared over WS after end (remove without final upsert).
    setStep((s) => (s === "running" ? "done" : s));
    setTrade((t) => {
      if (!t || t.status !== "in_progress") return t;
      return {
        ...t,
        status: "completed",
        guided_state: "completed",
        step_label: "Готово",
        ended_at: t.ended_at ?? Date.now(),
      };
    });
  }, [liveTrade]);

  const rebalanceInput: RebalanceInput | undefined = useMemo(() => {
    if (!preview || preview.coverage !== "needs_rebalance") return undefined;
    if (rebalanceChoice === "equal") return { mode: "equal_split" };
    return { mode: "pick_sources", sources: [rebalanceChoice] };
  }, [preview, rebalanceChoice]);

  useEffect(() => {
    if (!amountOk) {
      setPreview(null);
      setPreviewErr(null);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      setLoading(true);
      setPreviewErr(null);
      void previewRound({
        spreadId: spread.id,
        amountUsdt: amount,
        rebalance:
          rebalanceChoice === "equal"
            ? { mode: "equal_split" }
            : { mode: "pick_sources", sources: [rebalanceChoice] },
        accessToken,
      })
        .then((res) => {
          if (cancelled) return;
          if ("error" in res && !res.preview) {
            setPreview(null);
            setPreviewErr(res.message);
          } else if (res.preview) {
            setPreview(res.preview);
            setPreviewErr(null);
            const sug = res.preview.suggested_amount_usdt;
            if (
              !amountTouchedRef.current &&
              !suggestedAppliedRef.current &&
              typeof sug === "number" &&
              sug > 0
            ) {
              suggestedAppliedRef.current = true;
              setAmountText(formatSuggestedAmount(sug));
            }
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [
    amount,
    amountOk,
    liveKey,
    rebalanceChoice,
    accessToken,
    spread.id,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (step === "running") return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, step]);

  const go = (next: WizardStep, d: Dir) => {
    setDir(d);
    setAnimKey((k) => k + 1);
    setStep(next);
    setErr(null);
  };

  const buyFree =
    preview?.balances.buy_free_usdt ??
    balances.exchanges[spread.buy_exchange]?.free_usdt ??
    0;
  const others =
    preview?.balances.others ??
    ([...EXCHANGE_IDS] as ExchangeId[])
      .filter((ex) => ex !== spread.buy_exchange)
      .map((ex) => ({
        exchange: ex,
        free_usdt: balances.exchanges[ex]?.free_usdt ?? 0,
      }));
  const othersTotal =
    preview?.balances.others_total_usdt ??
    others.reduce((s, x) => s + x.free_usdt, 0);

  const netUsdt = preview?.quote?.expected_net_usdt;
  const netNegative =
    netUsdt != null && Number.isFinite(netUsdt) && netUsdt < 0;
  const needsRebalance = preview?.coverage === "needs_rebalance";
  const donorOptions = others.filter((o) => o.free_usdt > 0);
  const hardBlocker = preview?.blockers[0] ?? previewErr;

  useEffect(() => {
    if (!netNegative) {
      setLossGate(false);
      setLossConfirm(false);
    }
  }, [netNegative]);

  const staleReason = !spreadLive
    ? "Связка пропала с доски или ушла ниже фильтра"
    : !routeOk
      ? "Нет открытого маршрута сети"
      : blockedMarkers
        ? `Связка заблокирована: ${MARKER_RU[marker] ?? marker}`
        : null;

  const amountStepBlocked =
    !amountOk ||
    !preview ||
    preview.coverage === "insufficient" ||
    !!hardBlocker ||
    (loading && !preview) ||
    spreadUnusable;

  /** Simple path: skip separate confirm when no rebalance needed. */
  const collapseConfirm = !needsRebalance;

  const ensureLossOk = (): boolean => {
    if (!netNegative) return true;
    if (!lossGate) {
      setLossGate(true);
      return false;
    }
    return lossConfirm;
  };

  const advanceFromAmount = () => {
    if (amountStepBlocked) return;
    if (!ensureLossOk()) return;
    if (needsRebalance) go("rebalance", "forward");
    else if (collapseConfirm) void launch();
    else go("confirm", "forward");
  };

  const advanceFromRebalance = () => {
    if (!ensureLossOk()) return;
    go("confirm", "forward");
  };

  const launch = async () => {
    if (!amountOk || starting || spreadUnusable) return;
    if (netNegative && !lossConfirm) {
      setLossGate(true);
      return;
    }
    setStarting(true);
    setErr(null);
    try {
      const res = await startRound({
        spreadId: spread.id,
        amountUsdt: amount,
        rebalance: rebalanceInput,
        accessToken,
      });
      if ("error" in res) {
        setErr(res.message);
        if (res.preview) setPreview(res.preview);
        return;
      }
      setTrade(res.trade);
      onStarted(res.trade);
      go("running", "forward");
    } finally {
      setStarting(false);
    }
  };

  const onAbort = async () => {
    if (!active || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await abortRound(active.id, accessToken, {
        unwindConfirmed: unwindConfirm,
      });
      if ("error" in res) {
        if (res.trade) {
          setTrade(res.trade);
          onTradeUpdated?.(res.trade);
        }
        if (res.error === "unwind_confirm_required") {
          setUnwindConfirm(false);
        }
        setErr(res.message);
        return;
      }
      setTrade(res.trade);
      onEnded?.(res.trade, res.pnl);
      go("done", "forward");
    } catch {
      setErr("Сеть недоступна");
    } finally {
      setBusy(false);
    }
  };

  const onConfirmWd = async () => {
    if (!active || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await confirmWithdraw(active.id, accessToken);
      if ("error" in res) {
        setErr(res.message);
        return;
      }
      setTrade(res.trade);
      onTradeUpdated?.(res.trade);
    } catch {
      setErr("Сеть недоступна");
    } finally {
      setBusy(false);
    }
  };

  const onConfirmEq = async () => {
    if (!active || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await confirmEqualize(active.id, accessToken);
      if ("error" in res) {
        setErr(res.message);
        return;
      }
      setTrade(res.trade);
      onTradeUpdated?.(res.trade);
    } catch {
      setErr("Сеть недоступна");
    } finally {
      setBusy(false);
    }
  };

  const onSkipEq = async () => {
    if (!active || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await skipEqualize(active.id, accessToken);
      if ("error" in res) {
        setErr(res.message);
        return;
      }
      setTrade(res.trade);
      onTradeUpdated?.(res.trade);
    } catch {
      setErr("Сеть недоступна");
    } finally {
      setBusy(false);
    }
  };

  const preSteps = needsRebalance ? 3 : collapseConfirm ? 1 : 2;
  const progressLabel =
    step === "amount"
      ? `1 / ${preSteps}`
      : step === "rebalance"
        ? `2 / ${preSteps}`
        : step === "confirm"
          ? `${preSteps} / ${preSteps}`
          : step === "running"
            ? "Исполнение"
            : "Готово";

  const suggestedAmt =
    preview?.suggested_amount_usdt != null &&
    preview.suggested_amount_usdt > 0
      ? preview.suggested_amount_usdt
      : null;
  const suggestedLabel = suggestedAmt
    ? formatSuggestedAmount(suggestedAmt)
    : null;

  const amountChips = useMemo(() => {
    const cap = Math.max(
      smokeMaxUsdt,
      preview?.max_notional_usdt ?? smokeMaxUsdt,
      50,
    );
    const base = [50, 100, 500].filter((n) => n <= cap + 1e-9);
    if (!suggestedAmt) return base.map((n) => ({ n, kind: "fixed" as const }));
    const sugN = Number(formatSuggestedAmount(suggestedAmt));
    const rest = base.filter((n) => Math.abs(n - sugN) > 0.51);
    return [
      { n: sugN, kind: "suggested" as const },
      ...rest.map((n) => ({ n, kind: "fixed" as const })),
    ];
  }, [smokeMaxUsdt, preview?.max_notional_usdt, suggestedAmt]);

  const cappedByRu =
    preview?.suggested_capped_by === "balance"
      ? "баланс"
      : preview?.suggested_capped_by === "depth"
        ? "стакан"
        : preview?.suggested_capped_by === "rails"
          ? "лимит"
          : preview?.suggested_capped_by === "min_net"
            ? "net"
            : null;

  const body = (
    <div
      className="grw-backdrop"
      role="presentation"
      onClick={() => {
        if (step !== "running") onClose();
      }}
    >
      <div
        className="grw-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Запустить круг"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="grw-head">
          <div className="grw-head-main">
            <p className="grw-kicker mono">{progressLabel}</p>
            <h2>
              {step === "done"
                ? "Круг завершён"
                : step === "running"
                  ? "Круг идёт"
                  : "Запустить круг"}
            </h2>
            <p className="grw-route mono">
              {asset} · {buyName} → {sellName} · {networkLabel}
              {preview?.mode === "paper" || active?.mode === "paper"
                ? " · учебный"
                : preview?.mode === "live" || active?.mode === "live"
                  ? " · LIVE"
                  : ""}
              {!spreadLive ? " · устарело" : ""}
            </p>
            {step !== "running" && step !== "done" ? (
              <div className="grw-live mono">
                <span
                  className={
                    spread.net_pct >= 0 ? "is-pos" : "is-neg"
                  }
                >
                  net {formatNetPct(spread.net_pct)}
                </span>
                <span className="grw-live-sep">·</span>
                <span>{MARKER_RU[marker] ?? marker}</span>
                {episode ? (
                  <>
                    <span className="grw-live-sep">·</span>
                    <span>
                      {AGE_BAND_RU[episode.band]} ·{" "}
                      {fmtAboveThresholdShort(
                        episode.durationMs,
                        episode.thresholdPct,
                      )}
                    </span>
                  </>
                ) : null}
                <span className="grw-live-sep">·</span>
                <span>
                  buy {usdt(spread.buy_vwap)} / sell {usdt(spread.sell_vwap)}
                </span>
              </div>
            ) : null}
            {staleReason && step !== "running" && step !== "done" ? (
              <p className="grw-warn" style={{ marginTop: "0.35rem" }}>
                {staleReason}
              </p>
            ) : null}
          </div>
          <div className="grw-head-actions">
            {onOpenDetail && step !== "running" ? (
              <button
                type="button"
                className="link-btn"
                onClick={onOpenDetail}
              >
                Подробнее
              </button>
            ) : null}
            {step !== "running" ? (
              <button type="button" className="link-btn" onClick={onClose}>
                Закрыть
              </button>
            ) : null}
          </div>
        </header>

        <div
          key={`${step}-${animKey}`}
          className={`grw-pane grw-pane-${dir}`}
        >
          {step === "amount" ? (
            <>
              <label className="grw-field">
                Сумма круга, USDT
                {preview && preview.daily_remaining_usdt != null ? (
                  <span className="muted" style={{ fontWeight: 400 }}>
                    {" "}
                    · день {preview.daily_used_usdt.toFixed(0)}/
                    {preview.max_daily_notional_usdt} · ост.{" "}
                    {preview.daily_remaining_usdt.toFixed(0)}
                  </span>
                ) : null}
                <AmountInput
                  autoFocus
                  value={amountText}
                  onChange={(v) => {
                    amountTouchedRef.current = true;
                    setLossGate(false);
                    setLossConfirm(false);
                    setAmountText(v);
                  }}
                />
              </label>
              {amountChips.length > 0 ? (
                <div className="grw-amount-chips" role="group" aria-label="Быстрая сумма">
                  {amountChips.map(({ n, kind }) => (
                    <button
                      key={`${kind}-${n}`}
                      type="button"
                      className={`grw-chip${
                        kind === "suggested" ? " is-suggested" : ""
                      }${
                        amountOk && Math.abs(amount - n) < 0.051
                          ? " is-active"
                          : ""
                      }`}
                      title={
                        kind === "suggested"
                          ? "Лучшая по балансу и стакану"
                          : undefined
                      }
                      onClick={() => {
                        amountTouchedRef.current = true;
                        setLossGate(false);
                        setLossConfirm(false);
                        setAmountText(String(n));
                      }}
                    >
                      {kind === "suggested" ? `лучшая ${n}` : n}
                    </button>
                  ))}
                </div>
              ) : null}
              {suggestedLabel && cappedByRu ? (
                <p className="grw-hint mono" style={{ marginTop: "0.35rem" }}>
                  Лучшая ≈ {suggestedLabel} USDT · упёрлись в {cappedByRu}
                  {preview && preview.book_fillable_usdt > 0
                    ? ` · стакан ~${formatSuggestedAmount(preview.book_fillable_usdt)}`
                    : ""}
                </p>
              ) : null}

              {amountOk ? (
                <p
                  className={`grw-profit mono ${
                    netUsdt == null
                      ? "is-muted"
                      : netNegative
                        ? "is-neg"
                        : "is-pos"
                  }`}
                >
                  {loading && netUsdt == null
                    ? "Считаем прибыль…"
                    : netUsdt != null
                      ? `Чистая прибыль с круга ${usdt(netUsdt)} USDT`
                      : "Чистая прибыль с круга —"}
                  {loading && preview ? (
                    <span className="muted"> · обновляем…</span>
                  ) : null}
                </p>
              ) : (
                <p className="grw-profit mono is-muted">
                  Введите сумму круга
                </p>
              )}

              {collapseConfirm && preview && amountOk ? (
                <ul className="grw-summary mono grw-summary-compact">
                  <li>
                    <span>Сеть</span>
                    <strong>{networkLabel}</strong>
                  </li>
                  <li>
                    <span>Режим</span>
                    <strong>
                      {preview.mode === "paper" ? "учебный" : "live"}
                    </strong>
                  </li>
                </ul>
              ) : null}

              <div className="grw-balances mono">
                <div className="grw-bal-row">
                  <span>На {buyName}</span>
                  <strong
                    className={
                      amountOk && amount > buyFree + 1e-9 ? "is-neg" : undefined
                    }
                  >
                    {usdt(buyFree)} USDT
                  </strong>
                </div>
                <div className="grw-bal-row">
                  <span>На других</span>
                  <strong>{usdt(othersTotal)} USDT</strong>
                </div>
                <div className="grw-bal-others">
                  {others.map((o) => (
                    <span key={o.exchange}>
                      {EXCHANGE_RU[o.exchange] ?? o.exchange}{" "}
                      {usdt(o.free_usdt)}
                    </span>
                  ))}
                </div>
              </div>

              {lossGate && netNegative ? (
                <label className="grw-check">
                  <input
                    type="checkbox"
                    checked={lossConfirm}
                    onChange={(e) => setLossConfirm(e.target.checked)}
                  />
                  Понимаю, что круг убыточный — продолжить
                </label>
              ) : null}

              {hardBlocker && !staleReason ? (
                <p className="grw-warn">{hardBlocker}</p>
              ) : null}
              {preview?.warnings[0] && !hardBlocker && !staleReason ? (
                <p className="grw-hint">{preview.warnings[0]}</p>
              ) : null}

              {err && collapseConfirm ? (
                <p className="grw-warn">{err}</p>
              ) : null}

              <div className="grw-actions">
                <button
                  type="button"
                  className={`trade-btn trade-btn-buy grw-primary${
                    netNegative && !lossGate ? " is-loss" : ""
                  }`}
                  disabled={
                    amountStepBlocked ||
                    starting ||
                    (lossGate && netNegative && !lossConfirm)
                  }
                  onClick={advanceFromAmount}
                >
                  {collapseConfirm
                    ? starting
                      ? "Запуск…"
                      : preview?.mode === "paper"
                        ? "Запустить (учебный)"
                        : "Запустить круг"
                    : "Далее"}
                </button>
              </div>
            </>
          ) : null}

          {step === "rebalance" ? (
            <>
              <p className="grw-lead">
                Не хватает {usdt(Math.max(0, amount - buyFree))} USDT на{" "}
                {buyName}
              </p>
              <div className="grw-rebalance" role="radiogroup">
                <label className="grw-check">
                  <input
                    type="radio"
                    name="rebal"
                    checked={rebalanceChoice === "equal"}
                    onChange={() => setRebalanceChoice("equal")}
                  />
                  Поровну
                  {preview?.rebalance_plan && rebalanceChoice === "equal"
                    ? ` · ${preview.rebalance_plan.sources
                        .map(
                          (s) =>
                            `${EXCHANGE_RU[s.exchange] ?? s.exchange} ${usdt(s.amount_usdt)}`,
                        )
                        .join(" · ")}`
                    : ""}
                </label>
                {donorOptions.map((o) => (
                  <label key={o.exchange} className="grw-check">
                    <input
                      type="radio"
                      name="rebal"
                      checked={rebalanceChoice === o.exchange}
                      onChange={() => setRebalanceChoice(o.exchange)}
                    />
                    Только с {EXCHANGE_RU[o.exchange] ?? o.exchange}
                  </label>
                ))}
              </div>
              {preview?.quote && preview.quote.rebalance_fee_usdt > 0 ? (
                <p className="grw-hint mono">
                  Комиссия добора ≈ {usdt(preview.quote.rebalance_fee_usdt)}{" "}
                  USDT
                </p>
              ) : null}
              {lossGate && netNegative ? (
                <label className="grw-check">
                  <input
                    type="checkbox"
                    checked={lossConfirm}
                    onChange={(e) => setLossConfirm(e.target.checked)}
                  />
                  Понимаю, что круг убыточный — продолжить
                </label>
              ) : null}
              <div className="grw-actions">
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => go("amount", "back")}
                >
                  Назад
                </button>
                <button
                  type="button"
                  className={`trade-btn trade-btn-buy grw-primary${
                    netNegative && !lossGate ? " is-loss" : ""
                  }`}
                  disabled={lossGate && netNegative && !lossConfirm}
                  onClick={advanceFromRebalance}
                >
                  Далее
                </button>
              </div>
            </>
          ) : null}

          {step === "confirm" ? (
            <>
              <ul className="grw-summary mono">
                <li>
                  <span>Сумма</span>
                  <strong>{usdt(amount)} USDT</strong>
                </li>
                <li>
                  <span>Маршрут</span>
                  <strong>
                    {buyName} → {sellName}
                  </strong>
                </li>
                <li>
                  <span>Сеть</span>
                  <strong>{networkLabel}</strong>
                </li>
                {needsRebalance ? (
                  <li>
                    <span>Добор</span>
                    <strong>
                      {rebalanceChoice === "equal"
                        ? "поровну"
                        : EXCHANGE_RU[rebalanceChoice] ?? rebalanceChoice}
                    </strong>
                  </li>
                ) : null}
                <li>
                  <span>Прибыль</span>
                  <strong className={netNegative ? "is-neg" : "is-pos"}>
                    {netUsdt != null ? `${usdt(netUsdt)} USDT` : "—"}
                    {preview?.quote
                      ? ` (${fmtPct(preview.quote.expected_net_pct).trim()})`
                      : ""}
                  </strong>
                </li>
                <li>
                  <span>Режим</span>
                  <strong>
                    {preview?.mode === "paper" ? "учебный" : "live"}
                  </strong>
                </li>
              </ul>

              {netNegative ? (
                <label className="grw-check">
                  <input
                    type="checkbox"
                    checked={lossConfirm}
                    onChange={(e) => setLossConfirm(e.target.checked)}
                  />
                  Запускаю убыточный круг осознанно
                </label>
              ) : null}

              {err ? <p className="grw-warn">{err}</p> : null}

              <div className="grw-actions">
                <button
                  type="button"
                  className="link-btn"
                  onClick={() =>
                    go(needsRebalance ? "rebalance" : "amount", "back")
                  }
                >
                  Назад
                </button>
                <button
                  type="button"
                  className="trade-btn trade-btn-buy grw-primary"
                  disabled={
                    starting ||
                    spreadUnusable ||
                    (netNegative && !lossConfirm)
                  }
                  onClick={() => void launch()}
                >
                  {starting
                    ? "Запуск…"
                    : preview?.mode === "paper"
                      ? "Запустить (учебный)"
                      : "Запустить круг"}
                </button>
              </div>
            </>
          ) : null}

          {step === "running" && active ? (
            <>
              <div className="grw-run mono">
                <div className="grw-run-step">
                  {active.step_index != null ? (
                    <span className="grw-run-idx">{active.step_index}</span>
                  ) : null}
                  <strong>{active.step_label ?? active.guided_state}</strong>
                </div>
                <p className="grw-hint">
                  таймер {formatElapsed(Math.max(0, now - active.started_at))}
                  {" · "}
                  {usdt(active.notional_usdt)} USDT
                  {active.mode === "live" ? " · live" : " · учебный"}
                </p>
                {pnlView ? (
                  <p className="grw-hint">
                    {active.mode === "paper" ? (
                      <>
                        оценка на старте{" "}
                        <strong
                          className={
                            (pnlView.running_usdt ??
                              pnlView.expected_usdt ??
                              0) >= 0
                              ? "is-pos"
                              : "is-neg"
                          }
                        >
                          {usdt(
                            pnlView.running_usdt ??
                              pnlView.expected_usdt ??
                              active.expected_net_usdt ??
                              0,
                          )}{" "}
                          USDT
                        </strong>
                        {" · не на бирже"}
                      </>
                    ) : (
                      <>
                        P&L сейчас{" "}
                        <strong
                          className={
                            (pnlView.running_usdt ?? 0) >= 0
                              ? "is-pos"
                              : "is-neg"
                          }
                        >
                          {pnlView.running_usdt != null
                            ? `${usdt(pnlView.running_usdt)} USDT`
                            : "—"}
                        </strong>
                        {pnlView.basis
                          ? ` · ${GUIDED_PNL_BASIS_RU[pnlView.basis] ?? pnlView.basis}`
                          : ""}
                        {pnlView.expected_usdt != null ||
                        active.expected_net_usdt != null
                          ? ` · прогноз ${usdt(pnlView.expected_usdt ?? active.expected_net_usdt ?? 0)}`
                          : ""}
                      </>
                    )}
                  </p>
                ) : null}
                {active.buy_fill_qty != null && active.buy_fill_price != null ? (
                  <p className="grw-hint">
                    fill {active.buy_fill_qty} @ {usdt(active.buy_fill_price)}
                    {active.buy_fee_usdt != null
                      ? ` · fee ${usdt(active.buy_fee_usdt)}`
                      : ""}
                  </p>
                ) : null}
                {active.mode === "live" &&
                (active.guided_state === "rebalancing" ||
                  active.guided_state === "awaiting_rebalance_deposit") ? (
                  <p className="grw-hint">
                    Добор USDT на {buyName}. Адрес депозита должен быть в
                    whitelist вывода на биржах-донорах. Ждём зачисление…
                  </p>
                ) : null}
                {active.guided_state === "awaiting_withdraw_confirm" ? (
                  active.mode === "paper" ? (
                    <p className="grw-hint">
                      Учебный: вывод симулируется автоматически (без клика).
                    </p>
                  ) : (
                    <>
                      <p className="grw-warn">
                        Пауза перед выводом:{" "}
                        {active.step_label?.includes("fee")
                          ? "комиссия сети выше лимита или неизвестна"
                          : active.step_label?.includes("выключен")
                            ? "автовывод выключен в настройках"
                            : active.step_label?.includes("адреса")
                              ? `нет deposit-адреса на ${sellName}`
                              : (active.notes ?? "нужна проверка")}
                        . Можно «Продолжить вывод» после исправления или
                        «Остановить» (разворот на {buyName}).
                      </p>
                      {active.legs?.asset_withdraw?.fee_usdt != null ? (
                        <p className="grw-hint">
                          Fee сети:{" "}
                          {usdt(active.legs.asset_withdraw.fee_usdt)} USDT
                          {active.legs?.fee_quote?.withdraw_fee_usdt != null
                            ? ` · в preview было ${usdt(active.legs.fee_quote.withdraw_fee_usdt)}`
                            : ""}
                        </p>
                      ) : null}
                    </>
                  )
                ) : null}
                {active.mode === "live" &&
                (active.guided_state === "withdrawing" ||
                  active.guided_state === "awaiting_deposit") ? (
                  <p className="grw-hint">
                    Вывод отправлен. Ждём депозит на {sellName}… Abort больше не
                    разворачивает автоматически.
                  </p>
                ) : null}
                {active.guided_state === "selling" ||
                active.step_label?.includes("Разворачиваем") ? (
                  <p className="grw-hint">Разворачиваем остаток…</p>
                ) : null}
                <div className="grw-rail" aria-hidden>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <span
                      key={i}
                      className={
                        active.step_index != null && i < active.step_index
                          ? "is-done"
                          : active.step_index != null &&
                              i === active.step_index - 1
                            ? "is-active"
                            : undefined
                      }
                    />
                  ))}
                </div>
              </div>
              {err ? <p className="grw-warn">{err}</p> : null}
              {(active.unwind_confirm_required ||
                err?.includes("разворота")) &&
              active.status === "in_progress" ? (
                <label className="grw-check">
                  <input
                    type="checkbox"
                    checked={unwindConfirm}
                    onChange={(e) => setUnwindConfirm(e.target.checked)}
                  />
                  Подтверждаю разворот с возможной потерей
                </label>
              ) : null}
              <div className="grw-actions">
                {active.guided_state === "awaiting_withdraw_confirm" &&
                active.mode === "live" ? (
                  <button
                    type="button"
                    className="trade-btn trade-btn-buy grw-primary"
                    disabled={
                      busy ||
                      (!active.withdraw_address &&
                        !active.legs?.deposit_target?.address &&
                        !active.step_label?.includes("fee") &&
                        !active.step_label?.includes("выключен"))
                    }
                    title={
                      !active.withdraw_address &&
                      !active.legs?.deposit_target?.address
                        ? "Нет deposit-адреса на sell-бирже"
                        : undefined
                    }
                    onClick={() => void onConfirmWd()}
                  >
                    Продолжить вывод
                  </button>
                ) : null}
                {active.guided_state === "sell_filled" &&
                active.step_label === "Equalize · confirm" ? (
                  <div className="grw-eq-confirm">
                    <p className="grw-hint">
                      USDT перекладка после круга, не arb. Выравнивает free USDT
                      1/N между биржами.
                    </p>
                    {active.legs?.equalize ? (
                      <ul className="grw-summary mono grw-eq-legs">
                        <li>
                          <span>Legs</span>
                          <strong>{active.legs.equalize.legs.length}</strong>
                        </li>
                        <li>
                          <span>Σ amount</span>
                          <strong>
                            {usdt(
                              active.legs.equalize.legs.reduce(
                                (s, l) => s + (l.amount_usdt ?? 0),
                                0,
                              ),
                            )}{" "}
                            USDT
                          </strong>
                        </li>
                        <li>
                          <span>Fee ≈</span>
                          <strong>
                            {usdt(active.legs.equalize.est_fee_usdt)} USDT
                          </strong>
                        </li>
                        {active.legs.equalize.legs.slice(0, 4).map((l, i) => (
                          <li key={`${l.from}-${l.to}-${i}`}>
                            <span>
                              {l.from}→{l.to}
                            </span>
                            <strong>{usdt(l.amount_usdt)}</strong>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="grw-eq-actions">
                      <button
                        type="button"
                        className="trade-btn trade-btn-buy grw-primary"
                        disabled={busy}
                        onClick={() => void onConfirmEq()}
                      >
                        Подтвердить equalize
                      </button>
                      <button
                        type="button"
                        className="trade-btn"
                        disabled={busy}
                        onClick={() => void onSkipEq()}
                      >
                        Пропустить equalize
                      </button>
                    </div>
                  </div>
                ) : null}
                {isTerminal ? (
                  <button
                    type="button"
                    className="trade-btn trade-btn-buy grw-primary"
                    onClick={() => {
                      go("done", "forward");
                    }}
                  >
                    Завершить
                  </button>
                ) : (
                  <button
                    type="button"
                    className="trade-btn trade-btn-sell"
                    disabled={
                      busy ||
                      (Boolean(
                        active.unwind_confirm_required ||
                          err?.includes("разворота"),
                      ) &&
                        !unwindConfirm)
                    }
                    onClick={() => void onAbort()}
                  >
                    {active.mode === "live" &&
                    (active.buy_fill_qty ?? 0) > 0 &&
                    active.guided_state === "awaiting_withdraw_confirm"
                      ? "Остановить и развернуть"
                      : [
                            "withdrawing",
                            "awaiting_deposit",
                            "selling",
                          ].includes(active.guided_state ?? "")
                        ? "Пометить: внимание"
                        : "Остановить"}
                  </button>
                )}
              </div>
            </>
          ) : null}

          {step === "done" && active ? (
            <>
              <ul className="grw-summary mono">
                <li>
                  <span>Итог</span>
                  <strong>
                    {active.guided_state === "aborted_unwound"
                      ? "остановлен · развернуто"
                      : active.status === "completed"
                        ? active.mode === "paper"
                          ? "завершён · учебный"
                          : "завершён"
                        : active.status === "abandoned"
                          ? "остановлен"
                          : active.status}
                  </strong>
                </li>
                <li>
                  <span>Прогноз</span>
                  <strong>
                    {(pnlView?.expected_usdt ?? active.expected_net_usdt) !=
                    null
                      ? `${usdt(pnlView?.expected_usdt ?? active.expected_net_usdt ?? 0)} USDT`
                      : "—"}
                  </strong>
                </li>
                <li>
                  <span>
                    {active.mode === "paper" ? "Оценка" : "Факт"}
                  </span>
                  <strong
                    className={
                      active.mode === "paper"
                        ? undefined
                        : (active.realized_pnl_usdt ??
                              pnlView?.net_usdt ??
                              0) >= 0
                          ? "is-pos"
                          : "is-neg"
                    }
                  >
                    {active.mode === "paper"
                      ? `${usdt(pnlView?.expected_usdt ?? active.expected_net_usdt ?? 0)} USDT · не на бирже`
                      : active.realized_pnl_usdt != null
                        ? `${usdt(active.realized_pnl_usdt)} USDT`
                        : pnlView?.net_usdt != null
                          ? `${usdt(pnlView.net_usdt)} USDT`
                          : "—"}
                  </strong>
                </li>
                {active.mode !== "paper" &&
                (pnlView?.delta_vs_expected_usdt != null ||
                  (active.realized_pnl_usdt != null &&
                    active.expected_net_usdt != null)) ? (
                  <li>
                    <span>Δ к прогнозу</span>
                    <strong
                      className={
                        (pnlView?.delta_vs_expected_usdt ??
                          (active.realized_pnl_usdt ?? 0) -
                            (active.expected_net_usdt ?? 0)) >= 0
                          ? "is-pos"
                          : "is-neg"
                      }
                    >
                      {usdt(
                        pnlView?.delta_vs_expected_usdt ??
                          (active.realized_pnl_usdt ?? 0) -
                            (active.expected_net_usdt ?? 0),
                      )}{" "}
                      USDT
                    </strong>
                  </li>
                ) : null}
                {pnlView?.basis ? (
                  <li>
                    <span>базис</span>
                    <strong>
                      {GUIDED_PNL_BASIS_RU[pnlView.basis] ?? pnlView.basis}
                    </strong>
                  </li>
                ) : null}
                <li>
                  <span>Время</span>
                  <strong>
                    {active.ended_at
                      ? formatElapsed(active.ended_at - active.started_at)
                      : "—"}
                  </strong>
                </li>
                {active.status === "completed" ||
                active.guided_state === "completed" ||
                active.guided_state === "sell_filled" ? (
                  <li>
                    <span>USDT</span>
                    <strong>
                      {EXCHANGE_RU[active.sell_exchange] ??
                        active.sell_exchange}
                    </strong>
                  </li>
                ) : null}
                {active.legs?.equalize ? (
                  <li>
                    <span>equalize</span>
                    <strong className="mono">
                      {active.legs.equalize.skipped_reason
                        ? active.legs.equalize.skipped_reason
                        : `${active.legs.equalize.legs.length} leg · fee ${usdt(active.legs.equalize.est_fee_usdt)}`}
                      {active.legs.equalize.shadow ? " · shadow" : ""}
                    </strong>
                  </li>
                ) : null}
                {pnlView ? (
                  <li>
                    <span>fees</span>
                    <strong className="mono">
                      spot {usdt(pnlView.spot_fees_usdt ?? 0)}
                      {" · wd "}
                      {usdt(pnlView.withdraw_fee_usdt ?? 0)}
                      {" · rebal "}
                      {usdt(pnlView.rebalance_fee_usdt)}
                      {" · eq "}
                      {usdt(pnlView.equalize_fee_usdt)}
                    </strong>
                  </li>
                ) : null}
              </ul>
              <div className="grw-actions">
                <button
                  type="button"
                  className="trade-btn trade-btn-buy grw-primary"
                  onClick={onClose}
                >
                  Завершить
                </button>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );

  return createPortal(body, document.body);
}
