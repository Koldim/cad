import { useEffect, useState } from "react";
import type { ExchangeStatus } from "@cad/shared";
import { fmtAge, fmtPing } from "../lib/format";
import { HEALTH_RU, MODE_RU } from "../lib/i18n-ru";

const LABELS: Record<string, string> = {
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

/** Exchange name + Online + ping + last sync + free USDT share. */
export function ExchangeCard({
  status,
  sharePct,
  skewWarn,
  clockOffsetMs = 0,
}: {
  status: ExchangeStatus;
  /** Share of total free USDT (0–100). */
  sharePct?: number | null;
  skewWarn?: boolean;
  clockOffsetMs?: number;
}) {
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs);
  useEffect(() => {
    const tick = () => setNow(Date.now() + clockOffsetMs);
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [clockOffsetMs]);

  const title = LABELS[status.id] ?? status.id;
  const healthLabel = HEALTH_RU[status.health] ?? status.health;
  const modeLabel = status.mode
    ? (MODE_RU[status.mode] ?? status.mode)
    : null;
  const shareLabel =
    sharePct != null && Number.isFinite(sharePct)
      ? `${sharePct.toFixed(0)}%`
      : "—";

  return (
    <div
      className={`card card-slim${skewWarn ? " card-skew-warn" : ""}`}
      title={status.last_error ? `ошибка: ${status.last_error}` : undefined}
    >
      <div className="card-head">
        <div className="card-title">
          {title}
          {modeLabel ? <span className="card-mode">{modeLabel}</span> : null}
        </div>
        <span className={`status-pill status-${status.health}`}>
          <span className="sdot" />
          {healthLabel}
        </span>
      </div>
      <div className="card-meta card-meta-slim">
        <div>
          free <span className="mono">{shareLabel}</span>
        </div>
        <div>
          пинг <span className="mono">{fmtPing(status.ping_ms)}</span> мс
        </div>
        <div>
          синхр.{" "}
          <span className="mono">
            {status.health === "online" || status.health === "degraded"
              ? fmtAge(status.last_tick_at, now)
              : "—"}
          </span>
        </div>
      </div>
    </div>
  );
}
