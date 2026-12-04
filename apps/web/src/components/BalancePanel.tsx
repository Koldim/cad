import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { BalancesAggregate } from "@cad/shared";
import { EXCHANGE_IDS } from "@cad/shared";
import { gatewayHttp } from "../lib/apiBase";
import { fmtPrice } from "../lib/format";

const EX_LABEL: Record<string, string> = {
  bybit: "Bybit",
  gate: "Gate",
  bingx: "BingX",
  okx: "OKX",
  kucoin: "KuCoin",
  bitunix: "Bitunix",
  coinw: "CoinW",
  phemex: "Phemex",
  xt: "XT",
  blofin: "BloFin",
};

function fmtUsdt(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function ageLabel(ts: number, now: number): string {
  if (!ts) return "—";
  const a = Math.max(0, now - ts);
  if (a < 1000) return `${a} мс`;
  return `${(a / 1000).toFixed(1)} с`;
}

export function BalancePanel({
  balances,
  accessToken,
  clockOffsetMs = 0,
  onBalances,
}: {
  balances: BalancesAggregate;
  accessToken?: string | null;
  /** server_time − client now; corrects «обновлено» when local clock drifts. */
  clockOffsetMs?: number;
  /** Apply aggregate returned by refresh API (avoids waiting on WS). */
  onBalances?: (next: BalancesAggregate) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs);

  useEffect(() => {
    const tick = () => setNow(Date.now() + clockOffsetMs);
    tick();
    if (!open) return;
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [open, clockOffsetMs]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const rows = useMemo(() => {
    return EXCHANGE_IDS.map((id) => balances.exchanges[id]).filter(Boolean);
  }, [balances]);

  /** True when any published exchange balance is fixture/mock — not live API. */
  const isDemo = useMemo(() => {
    return rows.some((ex) => ex.mode === "mock");
  }, [rows]);

  const refresh = async () => {
    setBusy(true);
    try {
      const res = await fetch(`${gatewayHttp()}/api/balances/refresh`, {
        method: "POST",
        credentials: "include",
        headers: accessToken
          ? { Authorization: `Bearer ${accessToken}` }
          : undefined,
      });
      const data = (await res.json()) as {
        ok?: boolean;
        balances?: BalancesAggregate | null;
      };
      if (data.balances && onBalances) {
        onBalances(data.balances);
      }
    } finally {
      setBusy(false);
    }
  };

  const drawer =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            className="bal-drawer-backdrop"
            onClick={() => setOpen(false)}
            role="presentation"
          >
            <aside
              className="bal-drawer"
              role="dialog"
              aria-modal="true"
              aria-label="Детализация балансов"
              onClick={(e) => e.stopPropagation()}
            >
              <header className="bal-drawer-head">
                <div>
                  <h2>Балансы · USDT</h2>
                  <p className="bal-drawer-meta mono">
                    обновлено {ageLabel(balances.taken_at, now)}
                    {balances.stale ? " · устарело" : ""}
                    {isDemo ? " · демо (не live API)" : " · live API"}
                  </p>
                </div>
                <div className="admin-actions">
                  <button
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={() => void refresh()}
                  >
                    {busy ? "Обновляем…" : "Обновить"}
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setOpen(false)}
                  >
                    Закрыть
                  </button>
                </div>
              </header>

              <div className="bal-summary mono">
                Общий баланс {fmtUsdt(balances.total_free_usdt)} USDT · equity{" "}
                {fmtUsdt(balances.total_equity_usdt)} USDT
              </div>

              {rows.map((ex) => (
                <section key={ex.exchange} className="bal-ex-block">
                  <div className="bal-ex-head">
                    <strong>{EX_LABEL[ex.exchange] ?? ex.exchange}</strong>
                    <span className="mono">
                      {fmtUsdt(ex.equity_usdt)} USDT
                      {ex.mode === "mock"
                        ? " · демо"
                        : ex.mode === "live"
                          ? " · live"
                          : ""}
                      {ex.stale ? " · устарело" : ""}
                    </span>
                  </div>
                  <table className="data bal-table">
                    <thead>
                      <tr>
                        <th>Актив</th>
                        <th>Баланс</th>
                        <th>Locked</th>
                        <th>Total</th>
                        <th>Rate</th>
                        <th>USDT</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ex.assets.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="skel">
                            нет активов
                          </td>
                        </tr>
                      ) : (
                        ex.assets.map((a) => (
                          <tr key={a.asset}>
                            <td>
                              {a.asset}
                              {a.rate_degraded ? (
                                <span className="marker marker-CAUTION">
                                  rate?
                                </span>
                              ) : null}
                            </td>
                            <td className="cell-num">{fmtPrice(a.free)}</td>
                            <td className="cell-num">{fmtPrice(a.locked)}</td>
                            <td className="cell-num">{fmtPrice(a.total)}</td>
                            <td className="cell-num">{fmtPrice(a.usdt_rate)}</td>
                            <td className="cell-num">{fmtUsdt(a.usdt_value)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </section>
              ))}
            </aside>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        type="button"
        className={`balance-aggregate ${balances.stale ? "is-stale" : ""} ${isDemo ? "is-demo" : ""}`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={
          isDemo
            ? "Демо-балансы (mock). Live — только через API-ключи в Админ."
            : `Балансы live · обновлено ${ageLabel(balances.taken_at, now)}`
        }
      >
        <div className="bal-label">
          Общий баланс
          {isDemo ? <span className="bal-demo-badge">демо</span> : null}
          {balances.stale ? (
            <span className="bal-stale-badge">БАЛАНС?</span>
          ) : null}
        </div>
        <div className="bal-total mono">{fmtUsdt(balances.total_free_usdt)}</div>
      </button>
      {drawer}
    </>
  );
}
