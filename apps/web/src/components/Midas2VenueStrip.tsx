import { useMemo, useState } from "react";
import type { ExchangeId, ExchangeStatus } from "@cad/shared";
import type {
  Midas2FloatRiskStatus,
  Midas2FloatStatus,
  Midas2KpiStatus,
  Midas2VenueUi,
} from "../lib/autopilotApi";
import { EXCHANGE_RU, HEALTH_RU } from "../lib/i18n-ru";

function fmtUsd(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 100) return n.toFixed(0);
  return n.toFixed(1);
}

function fmtPct(n: number | null | undefined, digits = 0): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return `${n.toFixed(digits)}%`;
}

function fmtDelta(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "·";
  const sign = n > 0 ? "+" : "";
  return `${sign}${fmtUsd(n)}`;
}

function riskClass(mode: string | undefined): string {
  if (mode === "ok") return "is-ok";
  if (mode === "soft" || mode === "trim") return "is-warn";
  if (mode === "hard") return "is-bad";
  return "is-muted";
}

function deltaClass(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || Math.abs(n) < 0.5) return "is-flat";
  return n > 0 ? "is-up" : "is-down";
}

/** Compact equity sparkline (viewBox 0..100). */
function VenueSpark({ values }: { values: number[] }) {
  if (values.length < 2) {
    return <div className="m2-spark is-empty" aria-hidden />;
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(1e-6, max - min);
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * 100;
      const y = 18 - ((v - min) / span) * 16;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const last = values[values.length - 1]!;
  const first = values[0]!;
  const up = last >= first;
  return (
    <svg
      className={`m2-spark ${up ? "is-up" : "is-down"}`}
      viewBox="0 0 100 20"
      preserveAspectRatio="none"
      aria-hidden
    >
      <polyline fill="none" strokeWidth="1.6" points={pts} />
    </svg>
  );
}

function AssetLane({ venue }: { venue: Midas2VenueUi }) {
  const assets = venue.assets ?? [];
  if (!assets.length) {
    return (
      <div className="m2-asset-lane is-empty mono">
        ячейки {venue.cells_ok}/{venue.cells_total}
      </div>
    );
  }
  return (
    <div className="m2-asset-lane" role="list" aria-label="флоат по монетам">
      {assets.map((a) => (
        <div
          key={a.asset}
          role="listitem"
          className={`m2-asset-chip${a.ok ? " is-ok" : a.usdt > 1 ? " is-partial" : " is-empty"}`}
          title={`${a.asset}: ${fmtUsd(a.usdt)} из ${fmtUsd(a.target_usdt)} (${fmtPct(a.fill_pct)})`}
        >
          <span className="m2-asset-name">{a.asset}</span>
          <span className="m2-asset-bar" aria-hidden>
            <span
              className="m2-asset-fill"
              style={{ width: `${Math.min(100, a.fill_pct)}%` }}
            />
          </span>
          <span className="m2-asset-val mono">{fmtUsd(a.usdt)}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * MIDAS 2.0 pulpit: rich CORE4 venue panels (cash / inv / assets / 24h).
 * Legacy VenueStrip stays for v0.9 rollback view.
 */
export function Midas2VenueStrip({
  floatStatus,
  exchangeHealth,
  risk = null,
  kpi = null,
}: {
  floatStatus: Midas2FloatStatus;
  exchangeHealth: Partial<Record<ExchangeId, ExchangeStatus>>;
  risk?: Midas2FloatRiskStatus | null;
  kpi?: Midas2KpiStatus | null;
}) {
  const [satOpen, setSatOpen] = useState(false);
  const targetInvPct = Math.round(floatStatus.inv_frac * 100);
  const s = floatStatus.summary;
  const satsOff = floatStatus.satellites_enabled === false;

  const satEntries = useMemo(() => {
    return Object.entries(floatStatus.satellite_usdt).sort(
      (a, b) => b[1] - a[1],
    );
  }, [floatStatus.satellite_usdt]);

  const riskMode = risk?.mode ?? kpi?.risk.mode ?? "—";
  const idxRet = risk?.index_ret_pct ?? kpi?.risk.index_ret_pct ?? null;
  const riskTip = [
    risk?.note,
    risk?.planned?.slice(0, 4).join(" · "),
    risk?.soft_halt_until
      ? `пауза до ${new Date(risk.soft_halt_until).toLocaleString()}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="m2-venue-strip" role="region" aria-label="Биржи MIDAS 2.0">
      <div className="m2-venue-head">
        <span className="venue-strip-label">CORE4</span>
        <span
          className={`m2-pill ${s.ready ? "is-ok" : "is-warn"}`}
          title={`ячейки ${s.cells_ok}/${s.cells_total} · кэш ок ${s.cash_ok}/4 · флоат ${fmtPct(s.inv_pct_bank)} банка (цель ~${targetInvPct}%)`}
        >
          флоат {fmtPct(s.inv_pct_bank)} · цель {targetInvPct}%
        </span>
        <span
          className="m2-pill is-muted mono"
          title="Два KPI: arb = тень would_$ за день · всего = кэш+флоат MTM"
        >
          arb {fmtUsd(kpi?.arb.would_pnl_usdt_day ?? 0)}
          {kpi ? ` · ${kpi.arb.would_take}сд` : ""}
          {" · "}
          всего{" "}
          {fmtUsd(kpi?.equity.usdt ?? s.cash_actual_usdt + s.inv_actual_usdt)}
        </span>
        <span
          className={`m2-pill ${riskClass(String(riskMode))}`}
          title={riskTip || "риск флоата"}
        >
          риск {riskMode}
          {idxRet != null ? ` · инд ${fmtPct(idxRet, 1)}` : ""}
        </span>
        <span
          className="m2-pill is-muted mono"
          title={
            kpi?.ship?.size_note ||
            kpi?.ship?.one_leg.note ||
            "SHIP pack · one_leg SLA → EXEC при ≤6%"
          }
        >
          {kpi?.ship?.profile ?? "SHIP"}
          {kpi?.ship?.one_leg.one_leg_rate != null
            ? ` · 1leg ${fmtPct(kpi.ship.one_leg.one_leg_rate * 100, 0)}`
            : kpi?.ship?.legs_live
              ? " · live"
              : ""}
          {kpi?.ship?.size_unlocked && kpi.ship.quote_cap_usdt != null
            ? ` · ≤$${Math.round(kpi.ship.quote_cap_usdt)}`
            : ""}
        </span>
      </div>

      <div className="m2-core4-rail" role="list">
        {floatStatus.venues_ui.map((v) => {
          const id = v.venue as ExchangeId;
          const st = exchangeHealth[id];
          const health = st?.health ?? "unknown";
          const title = EXCHANGE_RU[id] ?? id;
          const healthRu = HEALTH_RU[health] ?? health;
          const invShare =
            v.equity_usdt > 1
              ? Math.min(100, (v.inv_usdt / v.equity_usdt) * 100)
              : 0;
          const d24 = v.equity_delta_24h_usdt ?? null;
          const d24pct = v.equity_delta_24h_pct ?? null;
          const balSrc = v.balance_source ?? null;
          const tip = [
            healthRu,
            balSrc ? `bals ${balSrc}` : null,
            `всего ${fmtUsd(v.equity_usdt)}`,
            `кэш ${fmtUsd(v.cash_usdt)} / ${fmtUsd(v.cash_target_usdt)}`,
            `флоат ${fmtUsd(v.inv_usdt)} · ${fmtPct(v.inv_pct)}`,
            d24 != null
              ? `24ч ${fmtDelta(d24)}${d24pct != null ? ` (${fmtPct(d24pct, 1)})` : ""}`
              : "24ч — (накапливается)",
            st?.last_error ? `ошибка: ${st.last_error}` : null,
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <article
              key={v.venue}
              role="listitem"
              className={`m2-core-tile hint-${v.health_hint}`}
              title={tip}
            >
              <header className="m2-core-top">
                <span className={`venue-dot health-${health}`} />
                <span className="venue-name">{title}</span>
                {balSrc ? (
                  <span
                    className={`m2-bals-src mono${
                      balSrc === "ws" || balSrc === "rest_safety"
                        ? " is-ws"
                        : " is-rest"
                    }`}
                    title={
                      balSrc === "ws"
                        ? "баланс: private WS"
                        : balSrc === "rest_safety"
                          ? "баланс: REST safety (WS live)"
                          : "баланс: REST"
                    }
                  >
                    {balSrc === "rest_safety" ? "ws·" : balSrc}
                  </span>
                ) : null}
                <span className={`m2-delta mono ${deltaClass(d24)}`}>
                  {fmtDelta(d24)}
                  {d24pct != null ? (
                    <span className="m2-delta-pct">{fmtPct(d24pct, 1)}</span>
                  ) : null}
                </span>
              </header>

              <div className="m2-equity-row">
                <div className="m2-equity-main mono">
                  <span className="m2-k">всего</span> {fmtUsd(v.equity_usdt)}
                </div>
                <VenueSpark values={v.spark ?? []} />
              </div>

              <div className="m2-core-rows mono">
                <div>
                  <span className="m2-k">кэш</span>{" "}
                  <span className={v.cash_ok ? "" : "is-gap"}>
                    {fmtUsd(v.cash_usdt)}
                  </span>
                  <span className="m2-dim">/{fmtUsd(v.cash_target_usdt)}</span>
                </div>
                <div>
                  <span className="m2-k">флоат</span>{" "}
                  <span>{fmtUsd(v.inv_usdt)}</span>
                  <span className="m2-dim">
                    {" "}
                    · {fmtPct(v.inv_pct)} · ячейки {v.cells_ok}/{v.cells_total}
                  </span>
                </div>
              </div>

              <div
                className="m2-mix-bar"
                aria-hidden
                title={`доля флоата ${fmtPct(invShare)}`}
              >
                <span className="m2-mix-inv" style={{ width: `${invShare}%` }} />
              </div>

              <AssetLane venue={v} />
            </article>
          );
        })}
      </div>

      {s.satellite_total_usdt > 50 ? (
        <div className="m2-sat-row">
          <button
            type="button"
            className={`m2-sat-chip is-warn${satsOff ? " is-off" : ""}`}
            onClick={() => setSatOpen((o) => !o)}
            aria-expanded={satOpen}
          >
            остаток на спутниках {fmtUsd(s.satellite_total_usdt)}
            <span className="m2-sat-chev">{satOpen ? "▾" : "▸"}</span>
          </button>
          {satOpen ? (
            <div className="m2-sat-list mono" role="list">
              {satEntries
                .filter(([, usdt]) => usdt > 1)
                .map(([id, usdt]) => (
                  <div key={id} role="listitem" className="m2-sat-item">
                    <span>{EXCHANGE_RU[id as ExchangeId] ?? id}</span>
                    <span>{fmtUsd(usdt)}</span>
                  </div>
                ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
