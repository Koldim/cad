import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  TRUST_BAND_HINT_RU,
  TRUST_BAND_RU,
  type BalancesAggregate,
  type DepthQuote,
  type SpreadRow,
  type TrustStatsBundle,
  type WalletAssetStatus,
} from "@cad/shared";
import { fmtPct, fmtPrice } from "../lib/format";
import { EXCHANGE_RU, MARKER_HINT_RU, MARKER_RU } from "../lib/i18n-ru";
import {
  markersTooltip,
  primaryMarker,
  secondaryMarkers,
} from "../lib/markers";
import { fetchDepthQuotes } from "../lib/spreadQuoteApi";
import {
  AGE_BAND_HINT_RU,
  AGE_BAND_RU,
  fmtAboveThresholdLong,
  type ThresholdEpisode,
} from "../lib/thresholdEpisode";
import { trustForSpread } from "../lib/trust";
import { buildTradeSteps } from "../lib/tradeSteps";
import { gatewayHttp } from "../lib/apiBase";
import { TradeActions } from "./TradeActions";

function ageLabel(ms: number): string {
  if (ms < 1000) return `${ms} мс`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} с`;
  return `${Math.floor(ms / 60_000)} м ${Math.floor((ms % 60_000) / 1000)} с`;
}

function tokenBase(symbol: string): string {
  return symbol.split("/")[0] ?? symbol;
}

function fmtTokenQty(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  if (n >= 0.01) return n.toFixed(6);
  return n.toFixed(8);
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function CopyBtn({ label, value }: { label: string; value: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      type="button"
      className="copy-chip"
      title={`Копировать ${label}`}
      onClick={() => {
        void copyText(value).then((done) => {
          if (!done) return;
          setOk(true);
          window.setTimeout(() => setOk(false), 1200);
        });
      }}
    >
      {ok ? "Скопировано" : `Копировать ${label}`}
    </button>
  );
}

/** Controlled amount field: empty allowed, no sticky leading zero. */
function AmountInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <input
      className="mono"
      type="text"
      inputMode="decimal"
      autoComplete="off"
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

function routeStatusRu(reason: string): string {
  switch (reason) {
    case "ok":
      return "Маршрут открыт";
    case "withdraw_closed":
      return "Вывод закрыт на бирже покупки";
    case "deposit_closed":
      return "Ввод закрыт на бирже продажи";
    case "no_common_network":
      return "Нет общей сети";
    case "stale":
      return "Данные сетей устарели";
    default:
      return "Статус сетей неизвестен";
  }
}

export function SpreadSidebar({
  spread,
  balances,
  wallets: _wallets,
  accessToken,
  episode,
  trustStats,
  onClose,
  onLaunchRound,
}: {
  spread: SpreadRow;
  balances: BalancesAggregate;
  wallets?: WalletAssetStatus[];
  accessToken?: string | null;
  episode?: ThresholdEpisode;
  trustStats?: TrustStatsBundle | null;
  onClose: () => void;
  onLaunchRound?: () => void;
}) {
  const [amountText, setAmountText] = useState(() =>
    String(spread.notional_usdt),
  );
  const [depthQuotes, setDepthQuotes] = useState<DepthQuote[] | null>(null);
  const [depthErr, setDepthErr] = useState<string | null>(null);
  const [depthLoading, setDepthLoading] = useState(false);
  const [guidedEnabled, setGuidedEnabled] = useState(false);
  const now = Date.now();
  const token = tokenBase(spread.symbol);
  const route = spread.transfer ?? null;
  const steps = useMemo(
    () => buildTradeSteps(spread, route),
    [spread, route],
  );

  useEffect(() => {
    setAmountText(String(spread.notional_usdt));
  }, [spread.id, spread.notional_usdt]);

  useEffect(() => {
    const headers: HeadersInit = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    void fetch(`${gatewayHttp()}/api/runtime-flags`, {
      credentials: "include",
      headers,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { guided_round_enabled?: boolean } | null) => {
        setGuidedEnabled(!!d?.guided_round_enabled);
      })
      .catch(() => setGuidedEnabled(false));
  }, [accessToken]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setDepthLoading(true);
    setDepthErr(null);
    void fetchDepthQuotes({
      buyExchange: spread.buy_exchange,
      sellExchange: spread.sell_exchange,
      symbol: spread.symbol,
      withdrawFeeUsdt: spread.withdraw_fee_usdt ?? route?.fee_usdt ?? null,
      accessToken,
    })
      .then((res) => {
        if (cancelled) return;
        setDepthQuotes(res.quotes);
      })
      .catch((err) => {
        if (cancelled) return;
        setDepthQuotes(null);
        setDepthErr(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDepthLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    spread.id,
    spread.buy_exchange,
    spread.sell_exchange,
    spread.symbol,
    spread.withdraw_fee_usdt,
    route?.fee_usdt,
    accessToken,
  ]);

  const amount =
    amountText === "" || amountText === "." ? NaN : Number(amountText);
  const amountOk = Number.isFinite(amount) && amount > 0;

  const buyFree = balances.exchanges[spread.buy_exchange]?.free_usdt ?? 0;
  const overFree = amountOk && amount > buyFree + 1e-9;
  const blocked =
    spread.markers.includes("BLOCK") ||
    spread.markers.includes("INSUFFICIENT") ||
    spread.markers.includes("WITHDRAW_CLOSED") ||
    spread.markers.includes("DEPOSIT_CLOSED") ||
    spread.markers.includes("NO_ROUTE") ||
    spread.markers.includes("FEE_HIGH") ||
    spread.markers.includes("BELOW_MIN_WD");

  const buyRate = spread.buy_vwap;
  const sellRate = spread.sell_vwap;
  const midRate =
    Number.isFinite(buyRate) && Number.isFinite(sellRate) && buyRate > 0
      ? (buyRate + sellRate) / 2
      : buyRate;

  const calc = useMemo(() => {
    if (!amountOk || !(buyRate > 0) || !(sellRate > 0)) {
      return null;
    }
    const tokenQty = amount / buyRate;
    const sellUsdt = tokenQty * sellRate;
    const fees = (spread.fees_pct / 100) * amount;
    const withdrawUsdt = route?.fee_usdt ?? 0;
    const netUsdt = sellUsdt - amount - fees - withdrawUsdt;
    const netPct = (netUsdt / amount) * 100;
    const netToken = midRate > 0 ? netUsdt / midRate : NaN;
    return { tokenQty, sellUsdt, fees, withdrawUsdt, netUsdt, netPct, netToken };
  }, [amount, amountOk, buyRate, sellRate, midRate, spread.fees_pct, route]);

  const lifetime = Math.max(0, now - (spread.first_seen_at ?? spread.ts));
  const primary = primaryMarker(spread.markers);
  const rest = secondaryMarkers(spread.markers, primary);
  const tip = markersTooltip(spread.markers, MARKER_RU, MARKER_HINT_RU);
  const trust = useMemo(
    () => trustForSpread(spread, episode, trustStats),
    [spread, episode, trustStats],
  );

  const body = (
    <div className="side-backdrop" onClick={onClose} role="presentation">
      <aside
        className="spread-sidebar"
        role="dialog"
        aria-modal="true"
        aria-label="Детали связки"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="side-head">
          <div>
            <h2>
              {spread.symbol} · купить{" "}
              {EXCHANGE_RU[spread.buy_exchange] ?? spread.buy_exchange} →
              продать{" "}
              {EXCHANGE_RU[spread.sell_exchange] ?? spread.sell_exchange}
            </h2>
            <p className="mono bubble-hint-meta">
              id {ageLabel(lifetime)} · объём расчёта{" "}
              {fmtPrice(spread.notional_usdt)} USDT
            </p>
            {episode ? (
              <p className="mono bubble-hint-meta age-line">
                {fmtAboveThresholdLong(episode)}
              </p>
            ) : (
              <p className="mono bubble-hint-meta age-line">
                сейчас ниже порога доски — таймер над порогом сброшен
              </p>
            )}
          </div>
          <button type="button" className="link-btn" onClick={onClose}>
            Закрыть
          </button>
        </header>

        <div className="side-markers">
          <span
            className={`marker marker-${primary} is-primary`}
            title={tip}
          >
            {MARKER_RU[primary] ?? primary}
          </span>
          {episode ? (
            <span
              className={`age-pill age-pill-${episode.band}`}
              title={AGE_BAND_HINT_RU[episode.band]}
            >
              {AGE_BAND_RU[episode.band]}
            </span>
          ) : null}
          <span
            className={`trust-pill trust-${trust.band}`}
            title={TRUST_BAND_HINT_RU[trust.band]}
          >
            доверие {TRUST_BAND_RU[trust.band]} · {trust.score}
          </span>
          {rest.length ? (
            <span className="marker-more" title={tip}>
              +{rest.length}{" "}
              {rest.map((m) => MARKER_RU[m] ?? m).join(", ")}
            </span>
          ) : null}
        </div>

        <section className="side-block">
          <h3>Доверие к сигналу</h3>
          <p className="bubble-hint-meta">
            {TRUST_BAND_HINT_RU[trust.band]} Фильтр шума, не прогноз $.
          </p>
          <ul className="trust-reasons">
            {trust.reasons.map((r) => (
              <li key={`${r.code}-${r.text}`} className="mono">
                <span className={r.delta >= 0 ? "trust-plus" : "trust-minus"}>
                  {r.delta >= 0 ? `+${r.delta}` : r.delta}
                </span>{" "}
                {r.text}
              </li>
            ))}
          </ul>
        </section>

        <section className="side-block">
          <h3>Монета / сеть</h3>
          <div className="side-route mono">
            <div className="side-route-row">
              <span>
                Монета: <strong>{token}</strong>
              </span>
              <CopyBtn label="тикер" value={token} />
            </div>
            <div className="side-route-row">
              <span>
                {route?.ok
                  ? `Сеть: ${route.network_label} · монета: ${token}`
                  : routeStatusRu(route?.reason ?? "unknown")}
              </span>
              {route?.ok && route.network_label ? (
                <CopyBtn label="сеть" value={route.network_label} />
              ) : null}
            </div>
            {route?.fee_usdt != null || spread.withdraw_fee_usdt != null ? (
              <div>
                Комиссия вывода ≈{" "}
                <strong>
                  {fmtPrice(route?.fee_usdt ?? spread.withdraw_fee_usdt ?? 0)}
                </strong>{" "}
                USDT
                {route?.withdraw_fee != null
                  ? ` (${fmtTokenQty(route.withdraw_fee)} ${token})`
                  : ""}
                {spread.fee_source === "wallet"
                  ? " · учтена в net"
                  : spread.fee_source === "pct_fallback"
                    ? " · фикс. %"
                    : ""}
              </div>
            ) : route?.ok ? (
              <div className="side-warn">
                Комиссия вывода неизвестна — net без абсолютного fee
              </div>
            ) : null}
          </div>
        </section>

        <section className="side-block">
          <h3>Чистый спред по объёму</h3>
          {depthLoading ? (
            <p className="mono bubble-hint-meta">Считаем стакан…</p>
          ) : null}
          {depthErr ? <p className="side-warn">{depthErr}</p> : null}
          {depthQuotes?.length ? (
            <table className="depth-table mono">
              <thead>
                <tr>
                  <th>Объём</th>
                  <th>Net</th>
                  <th>Стакан</th>
                </tr>
              </thead>
              <tbody>
                {depthQuotes.map((q) => (
                  <tr
                    key={q.notional_usdt}
                    className={q.thin ? "depth-thin" : undefined}
                  >
                    <td>${Math.round(q.notional_usdt).toLocaleString("en-US")}</td>
                    <td className={q.net_pct >= 0 ? "net-pos" : "net-neg"}>
                      {fmtPct(q.net_pct)}
                    </td>
                    <td>{q.thin ? "тонкий" : "ок"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </section>

        <section className="side-block">
          <h3>Шаги</h3>
          <ol className="side-check bubble-hint-steps">
            {steps.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ol>
        </section>

        {guidedEnabled ? (
          <section className="side-block">
            <button
              type="button"
              className="trade-btn trade-btn-buy guided-launch-btn"
              disabled={blocked}
              onClick={() => onLaunchRound?.()}
            >
              Запустить круг
            </button>
            <p className="mono bubble-hint-meta" style={{ marginTop: "0.35rem" }}>
              Пошаговый запуск · учебный режим
            </p>
          </section>
        ) : null}

        <section className="side-block">
          <h3>Биржи</h3>
          <TradeActions
            buyExchange={spread.buy_exchange}
            sellExchange={spread.sell_exchange}
            symbol={spread.symbol}
            disabled={blocked}
          />
        </section>

        <section className="side-block">
          <h3>Калькулятор</h3>
          <label className="side-field">
            Объём USDT
            <AmountInput value={amountText} onChange={setAmountText} />
          </label>
          <div className="side-calc mono">
            <div>
              Купить по <strong>{fmtPrice(buyRate)}</strong>
            </div>
            <div>
              Продать по <strong>{fmtPrice(sellRate)}</strong>
            </div>
            {calc ? (
              <>
                <div>
                  Получите ≈ <strong>{fmtTokenQty(calc.tokenQty)}</strong>{" "}
                  {token}
                </div>
                <div>
                  Комиссии ≈ <strong>{fmtPrice(calc.fees)}</strong> USDT (
                  {fmtPct(spread.fees_pct)})
                </div>
                {calc.withdrawUsdt > 0 ? (
                  <div>
                    Вывод сети ≈ <strong>{fmtPrice(calc.withdrawUsdt)}</strong>{" "}
                    USDT
                  </div>
                ) : null}
                <div className={calc.netUsdt >= 0 ? "net-pos" : "net-neg"}>
                  Чистая прибыль ≈ <strong>{fmtPrice(calc.netUsdt)}</strong>{" "}
                  USDT ({fmtPct(calc.netPct)})
                </div>
                <div className={calc.netUsdt >= 0 ? "net-pos" : "net-neg"}>
                  ≈ <strong>{fmtTokenQty(calc.netToken)}</strong> {token}
                </div>
              </>
            ) : (
              <div>Введите объём — посчитаем прибыль</div>
            )}
          </div>
          {overFree ? (
            <p className="side-warn">
              Объём больше баланса на{" "}
              {EXCHANGE_RU[spread.buy_exchange] ?? spread.buy_exchange} (
              {fmtPrice(buyFree)} USDT)
            </p>
          ) : null}
        </section>
      </aside>
    </div>
  );

  return createPortal(body, document.body);
}
