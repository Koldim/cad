import { useCallback, useId, useMemo, useState } from "react";
import type { ExchangeHealth, ExchangeId, VenueBalance } from "../types";
import type { Midas2FloatStatus, Midas2VenueUi } from "../../../lib/autopilotApi";

function fmtUsd(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 100) return n.toFixed(0);
  return n.toFixed(1);
}

function fmtPct(n: number | null | undefined, digits = 0): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return `${n.toFixed(digits)}%`;
}

function fmtSignedPct(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(digits)}%`;
}

function fmtDelta(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "·";
  const sign = n > 0 ? "+" : "";
  return `${sign}${fmtUsd(n)}`;
}

function deltaTone(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || Math.abs(n) < 0.5) return "flat";
  return n > 0 ? "up" : "down";
}

function assetTone(ok: boolean, usdt: number): "ok" | "partial" | "empty" {
  if (ok) return "ok";
  if (usdt > 1) return "partial";
  return "empty";
}

function assetStatusRu(tone: "ok" | "partial" | "empty"): string {
  if (tone === "ok") return "цель";
  if (tone === "partial") return "мало";
  return "нет";
}

function fmtPing(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  return `${Math.round(ms)}мс`;
}

function pingTone(
  health: ExchangeHealth,
  ms: number | null | undefined,
): string {
  if (health === "down" || health === "reconnecting") return "down";
  if (health === "degraded") return "degraded";
  if (ms == null || !Number.isFinite(ms)) return "flat";
  if (ms <= 120) return "ok";
  if (ms <= 280) return "degraded";
  return "down";
}

/** Interactive equity spark: hover/tap → value at nearest sample. */
function VenueSpark({ values }: { values: number[] }) {
  const [idx, setIdx] = useState<number | null>(null);
  const gid = useId();

  const geom = useMemo(() => {
    if (values.length < 2) return null;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = Math.max(1e-6, max - min);
    const points = values.map((v, i) => {
      const x = (i / (values.length - 1)) * 100;
      const y = 18 - ((v - min) / span) * 16;
      return { x, y, v, i };
    });
    const pts = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const up = values[values.length - 1]! >= values[0]!;
    return { points, pts, up, min, max };
  }, [values]);

  const pick = useCallback(
    (clientX: number, target: SVGSVGElement) => {
      if (!geom) return;
      const rect = target.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const i = Math.round(ratio * (values.length - 1));
      setIdx(i);
    },
    [geom, values.length],
  );

  if (!geom) {
    return <div className="bal-spark empty" aria-hidden />;
  }

  const active = idx != null ? geom.points[idx] : null;
  const tip = active ? fmtUsd(active.v) : null;

  return (
    <div className="bal-spark-wrap">
      {tip ? (
        <span className="bal-spark-tip" aria-live="polite">
          {tip}
        </span>
      ) : (
        <span className="bal-spark-tip is-hint">график</span>
      )}
      <svg
        className={`bal-spark ${geom.up ? "up" : "down"}`}
        viewBox="0 0 100 20"
        preserveAspectRatio="none"
        role="img"
        aria-label="История капитала биржи"
        onPointerMove={(e) => pick(e.clientX, e.currentTarget)}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          pick(e.clientX, e.currentTarget);
        }}
        onPointerLeave={() => setIdx(null)}
        onPointerUp={() => setIdx(null)}
      >
        <defs>
          <linearGradient id={`${gid}-fill`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <polygon
          fill={`url(#${gid}-fill)`}
          points={`0,20 ${geom.pts} 100,20`}
        />
        <polyline fill="none" strokeWidth="1.7" points={geom.pts} />
        {active ? (
          <>
            <line
              x1={active.x}
              x2={active.x}
              y1="1"
              y2="19"
              className="bal-spark-guide"
            />
            <circle cx={active.x} cy={active.y} r="1.8" className="bal-spark-dot" />
          </>
        ) : null}
      </svg>
    </div>
  );
}

function CoreTile({
  v,
  health,
  label,
  pingMs,
}: {
  v: Midas2VenueUi;
  health: ExchangeHealth;
  label: string;
  pingMs: number | null;
}) {
  const d24 = v.equity_delta_24h_usdt ?? null;
  const d24pct = v.equity_delta_24h_pct ?? null;
  const invShare =
    v.equity_usdt > 1 ? Math.min(100, (v.inv_usdt / v.equity_usdt) * 100) : 0;
  const assets = v.assets ?? [];
  const tip = [
    `всего ${fmtUsd(v.equity_usdt)}`,
    `кэш ${fmtUsd(v.cash_usdt)} / ${fmtUsd(v.cash_target_usdt)}`,
    `флоат ${fmtUsd(v.inv_usdt)} · ${fmtPct(v.inv_pct)}`,
    `ячейки ${v.cells_ok}/${v.cells_total}`,
    v.balance_source ? `bals ${v.balance_source}` : null,
    d24 != null ? `24ч ${fmtDelta(d24)}` : null,
    `пинг ${fmtPing(pingMs)}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <article className={`bal bal-rich hint-${v.health_hint}`} title={tip}>
      <div className="bal-top">
        <span className="venue-name">{label}</span>
        <span
          className={`bal-ping ${pingTone(health, pingMs)}`}
          title={
            health === "online"
              ? "пинг фида"
              : health === "degraded"
                ? "фид деградирован"
                : "фид офлайн"
          }
        >
          <i className="bal-ping-dot" aria-hidden />
          {fmtPing(pingMs)}
        </span>
      </div>

      <div className="bal-eq-row">
        <div className="bal-cash-block">
          <div className="bal-cash" title="кэш + флоат">
            {fmtUsd(v.equity_usdt)}
          </div>
          <div className={`bal-delta inline ${deltaTone(d24)}`} title="изменение за 24ч">
            24ч {fmtDelta(d24)}
            {d24pct != null ? (
              <span className="bal-delta-pct">{fmtPct(d24pct, 1)}</span>
            ) : null}
          </div>
        </div>
        <VenueSpark values={v.spark ?? []} />
      </div>

      <div className="bal-meta">
        <span>
          кэш{" "}
          <b className={v.cash_ok ? undefined : "gap"}>{fmtUsd(v.cash_usdt)}</b>
          <i>/{fmtUsd(v.cash_target_usdt)}</i>
        </span>
        <span>
          флоат <b>{fmtUsd(v.inv_usdt)}</b>
          <i>
            · {fmtPct(v.inv_pct)} · {v.cells_ok}/{v.cells_total}
          </i>
        </span>
      </div>

      <div className="bal-bar mix" aria-hidden>
        <i style={{ width: `${invShare}%` }} />
      </div>

      {assets.length ? (
        <div className="bal-assets" role="list" aria-label="флоат по монетам">
          {assets.map((a) => {
            const tone = assetTone(a.ok, a.usdt);
            const st = assetStatusRu(tone);
            return (
              <div
                key={a.asset}
                role="listitem"
                className={`bal-asset ${tone}`}
                title={`${a.asset}: ${fmtUsd(a.usdt)} из цели ${fmtUsd(a.target_usdt)} · ${st} (${fmtPct(a.fill_pct)})`}
              >
                <span className="bal-asset-name">{a.asset}</span>
                <span className="bal-asset-track" aria-hidden>
                  <span style={{ width: `${Math.min(100, a.fill_pct)}%` }} />
                </span>
                <span className="bal-asset-val">{fmtUsd(a.usdt)}</span>
                <span className="bal-asset-st">{st}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </article>
  );
}

/**
 * Operator shell balances — CORE4 float tiles (+ cold residual strip).
 */
export function BalanceGrid(props: {
  venues: VenueBalance[];
  floatStatus?: Midas2FloatStatus | null;
}) {
  const float = props.floatStatus ?? null;
  const healthById = new Map(
    props.venues.map((v) => [v.exchange, v.health] as const),
  );
  const pingById = new Map(
    props.venues.map((v) => [v.exchange, v.ping_ms ?? null] as const),
  );
  const labelById = new Map(
    props.venues.map((v) => [v.exchange, v.label] as const),
  );

  if (float?.venues_ui?.length) {
    const s = float.summary;
    const targetInv = Math.round(float.inv_frac * 100);
    const eq = s.cash_actual_usdt + s.inv_actual_usdt;
    const satEntries = Object.entries(float.satellite_usdt).sort(
      (a, b) => b[1] - a[1],
    );
    let d24Sum = 0;
    let d24Known = 0;
    for (const v of float.venues_ui) {
      const d = v.equity_delta_24h_usdt;
      if (d == null || !Number.isFinite(d)) continue;
      d24Sum += d;
      d24Known += 1;
    }
    const d24 = d24Known > 0 ? d24Sum : null;
    const base = d24 != null ? eq - d24 : null;
    const d24pct =
      d24 != null && base != null && base > 1 ? (d24 / base) * 100 : null;

    return (
      <section className="balances balances-m2" aria-label="Балансы CORE4">
        <div className="bal-total bal-total-m2">
          <div className="bal-total-main">
            <span className="bal-total-k">Всего</span>
            <div className="bal-total-value-row">
              <strong>{fmtUsd(eq)}</strong>
              {d24 != null ? (
                <span
                  className={`bal-total-delta ${deltaTone(d24)}`}
                  title="изменение банка CORE4 за ~24ч"
                >
                  <span className="bal-total-delta-usd">{fmtDelta(d24)}</span>
                  {d24pct != null ? (
                    <span className="bal-total-delta-pct">
                      {fmtSignedPct(d24pct, 1)}
                    </span>
                  ) : null}
                </span>
              ) : null}
            </div>
          </div>
          <div className="bal-total-side">
            <span
              className={`bal-total-pill${s.ready ? " ok" : ""}`}
              title={`ячейки флоата ${s.cells_ok}/${s.cells_total}`}
            >
              Флоат {Math.round(s.inv_pct_bank)}/{targetInv}
            </span>
            <span className="bal-total-split">
              <span>кэш {fmtUsd(s.cash_actual_usdt)}</span>
              <span>флоат {fmtUsd(s.inv_actual_usdt)}</span>
            </span>
          </div>
        </div>

        <div className="bal-scroll" tabIndex={0}>
          <div className="bal-scroll-inner bal-scroll-rich">
            {float.venues_ui.map((v) => {
              const id = v.venue as ExchangeId;
              return (
                <CoreTile
                  key={v.venue}
                  v={v}
                  health={healthById.get(id) ?? "down"}
                  label={labelById.get(id) ?? v.venue}
                  pingMs={pingById.get(id) ?? null}
                />
              );
            })}
          </div>
        </div>

        {s.satellite_total_usdt > 50 ? (
          <div className="bal-sat" aria-label="остаток на спутниках">
            <div className="bal-sat-head">
              <span>остаток на спутниках</span>
              <span>{fmtUsd(s.satellite_total_usdt)}</span>
            </div>
            <div className="bal-sat-chips">
              {satEntries
                .filter(([, usdt]) => usdt > 1)
                .map(([id, usdt]) => (
                  <span key={id} className="bal-sat-chip warn">
                    {labelById.get(id as ExchangeId) ?? id}
                    <b>{fmtUsd(usdt)}</b>
                  </span>
                ))}
            </div>
          </div>
        ) : null}
      </section>
    );
  }

  const total = props.venues.reduce((sum, v) => sum + v.cash_usdt, 0);
  const cash = props.venues.map((v) => v.cash_usdt);
  const avg =
    cash.length > 0 ? cash.reduce((a, b) => a + b, 0) / cash.length : 0;
  const skew =
    avg > 0
      ? Math.min(
          100,
          (Math.max(...cash.map((c) => Math.abs(c - avg))) / avg) * 100,
        )
      : 0;
  const fair = total / Math.max(1, props.venues.length);

  return (
    <section className="balances" aria-label="Балансы">
      <div className="bal-total">
        <span>Свободно</span>
        <strong>{total.toFixed(2)}</strong>
        <span className="bal-total-skew" title="перекос относительно среднего">
          перекос {skew.toFixed(0)}%
        </span>
      </div>
      <div className="bal-scroll" tabIndex={0}>
        <div className="bal-scroll-inner">
          {props.venues.map((v) => {
            const share = total > 0 ? (v.cash_usdt / total) * 100 : 0;
            const lean = fair > 0 ? ((v.cash_usdt - fair) / fair) * 100 : 0;
            return (
              <div className="bal" key={v.exchange}>
                <div className="bal-top">
                  <span className="venue-name">{v.label}</span>
                  <span
                    className={`bal-ping ${pingTone(v.health, v.ping_ms)}`}
                  >
                    <i className="bal-ping-dot" aria-hidden />
                    {fmtPing(v.ping_ms)}
                  </span>
                </div>
                <div className="bal-cash">{v.cash_usdt.toFixed(2)}</div>
                <div className="bal-eq">
                  всего {v.equity_usdt.toFixed(1)}
                  {Math.abs(lean) >= 8 ? (
                    <span className={lean > 0 ? "lean-hi" : "lean-lo"}>
                      {lean > 0 ? "+" : ""}
                      {lean.toFixed(0)}%
                    </span>
                  ) : null}
                </div>
                <div className="bal-bar" aria-hidden="true">
                  <i
                    style={{
                      width: `${Math.min(100, Math.max(4, share))}%`,
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
