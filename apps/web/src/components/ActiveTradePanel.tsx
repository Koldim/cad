import { useEffect, useState } from "react";
import type { ExecutedTrade, PnlSummary } from "@cad/shared";
import { fmtPct, fmtPrice } from "../lib/format";
import { EXCHANGE_RU } from "../lib/i18n-ru";
import { abortRound, confirmWithdraw } from "../lib/roundsApi";
import { endTrade } from "../lib/tradesApi";

function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) {
    return `${h}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function ActiveTradePanel({
  trade,
  accessToken,
  onEnded,
  onUpdated,
  busy,
  setBusy,
}: {
  trade: ExecutedTrade;
  accessToken?: string | null;
  onEnded: (trade: ExecutedTrade, pnl?: PnlSummary) => void;
  onUpdated?: (trade: ExecutedTrade) => void;
  busy: boolean;
  setBusy: (v: boolean) => void;
}) {
  const [now, setNow] = useState(Date.now());
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const elapsed = Math.max(0, now - trade.started_at);
  const buy = EXCHANGE_RU[trade.buy_exchange] ?? trade.buy_exchange;
  const sell = EXCHANGE_RU[trade.sell_exchange] ?? trade.sell_exchange;
  const guided = trade.kind === "guided";
  const needWithdrawConfirm =
    guided && trade.guided_state === "awaiting_withdraw_confirm";

  const finishManual = async (action: "complete" | "abandon" | "fail") => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await endTrade(trade.id, action, accessToken);
      if ("error" in res) {
        setErr(res.message);
        return;
      }
      onEnded(res.trade, res.pnl);
    } catch {
      setErr("Сеть недоступна");
    } finally {
      setBusy(false);
    }
  };

  const onAbort = async () => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await abortRound(trade.id, accessToken);
      if ("error" in res) {
        setErr(res.message);
        return;
      }
      onEnded(res.trade, res.pnl);
    } catch {
      setErr("Сеть недоступна");
    } finally {
      setBusy(false);
    }
  };

  const onConfirmWithdraw = async () => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await confirmWithdraw(trade.id, accessToken);
      if ("error" in res) {
        setErr(res.message);
        return;
      }
      onUpdated?.(res.trade);
    } catch {
      setErr("Сеть недоступна");
    } finally {
      setBusy(false);
    }
  };

  const stepText = guided && trade.step_label
    ? `${trade.step_index != null ? `${trade.step_index} · ` : ""}${trade.step_label}`
    : null;

  const pnlText = (() => {
    if (!guided || !trade.legs?.pnl) return null;
    if (trade.mode === "paper") {
      const v = trade.legs.pnl.expected_usdt ?? trade.expected_net_usdt;
      return v != null ? `${fmtPrice(v).trim()} USDT · не факт` : null;
    }
    const v =
      trade.legs.pnl.running_usdt ?? trade.realized_pnl_usdt ?? null;
    return v != null ? `${fmtPrice(v).trim()} USDT` : null;
  })();

  return (
    <div className="active-trade" role="region" aria-label="Сделка в работе">
      <div className="active-trade-main">
        <div className="active-trade-title">
          <span className="active-trade-badge">
            {guided
              ? trade.mode === "paper"
                ? "КРУГ · УЧЕБНЫЙ"
                : "КРУГ"
              : "В РАБОТЕ"}
          </span>{" "}
          <strong>
            {trade.symbol} · BUY {buy} → SELL {sell}
          </strong>
        </div>
        <div className="active-trade-primary mono">
          <span className="active-trade-timer">
            {formatElapsed(elapsed)}
          </span>
          {stepText ? (
            <span className="active-trade-step">{stepText}</span>
          ) : null}
        </div>
        <div className="active-trade-meta mono">
          <span>{fmtPrice(trade.notional_usdt).trim()} USDT</span>
          {trade.network_label ? <span>{trade.network_label}</span> : null}
          {trade.expected_net_pct != null ? (
            <span>прогноз {fmtPct(trade.expected_net_pct).trim()}</span>
          ) : trade.net_pct_at_take != null ? (
            <span>net@take {fmtPct(trade.net_pct_at_take).trim()}</span>
          ) : null}
          {pnlText ? (
            <span>
              {trade.mode === "paper" ? "оценка" : "P&L"} {pnlText}
            </span>
          ) : null}
          {needWithdrawConfirm &&
          trade.legs?.asset_withdraw?.fee_usdt != null ? (
            <span>
              fee {fmtPrice(trade.legs.asset_withdraw.fee_usdt).trim()} USDT
            </span>
          ) : null}
        </div>
        {err ? <p className="side-warn">{err}</p> : null}
      </div>
      <div className="active-trade-actions">
        {guided ? (
          <>
            {needWithdrawConfirm && trade.mode === "live" ? (
              <button
                type="button"
                className="trade-btn trade-btn-buy"
                disabled={busy}
                onClick={() => void onConfirmWithdraw()}
              >
                Продолжить вывод
              </button>
            ) : null}
            <button
              type="button"
              className="trade-btn trade-btn-sell"
              disabled={busy}
              onClick={() => void onAbort()}
            >
              Остановить
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="trade-btn trade-btn-buy"
              disabled={busy}
              onClick={() => void finishManual("complete")}
            >
              Завершить
            </button>
            <button
              type="button"
              className="trade-btn trade-btn-sell"
              disabled={busy}
              onClick={() => void finishManual("abandon")}
            >
              Отменить
            </button>
          </>
        )}
      </div>
    </div>
  );
}
