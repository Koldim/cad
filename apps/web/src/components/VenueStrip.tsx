import { useEffect, useState } from "react";
import type { ExchangeId, ExchangeStatus } from "@cad/shared";
import { fmtAge, fmtPing } from "../lib/format";
import { EXCHANGE_RU, HEALTH_RU, MODE_RU } from "../lib/i18n-ru";

export type VenueStripItem = {
  id: ExchangeId;
  status: ExchangeStatus;
  sharePct: number | null;
  freeUsdt?: number | null;
  skewWarn: boolean;
};

function fmtFree(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 100) return n.toFixed(0);
  return n.toFixed(1);
}

/**
 * Compact 5-venue rail: name + health + free USDT.
 * Ping / sync / mode live in tooltip — glance stays calm.
 */
export function VenueStrip({
  items,
  skewPct,
  clockOffsetMs = 0,
}: {
  items: VenueStripItem[];
  /** Overall inventory skew %, when known. */
  skewPct?: number | null;
  /** server_time − client now; corrects sync age when local clock drifts. */
  clockOffsetMs?: number;
}) {
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs);
  useEffect(() => {
    const tick = () => setNow(Date.now() + clockOffsetMs);
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [clockOffsetMs]);

  const skewHigh = skewPct != null && skewPct > 12;

  return (
    <div className="venue-strip" role="list" aria-label="Биржи">
      <div className="venue-strip-head">
        <span className="venue-strip-label">Биржи</span>
        {skewHigh ? (
          <span
            className="venue-skew-pill"
            title={`Перекос free USDT ≈ ${skewPct!.toFixed(0)}% — имеет смысл equalize / добор`}
          >
            перекос {skewPct!.toFixed(0)}%
          </span>
        ) : null}
      </div>
      <div className="venue-strip-rail">
        {items.map((it) => {
          const title = EXCHANGE_RU[it.id] ?? it.id;
          const healthLabel = HEALTH_RU[it.status.health] ?? it.status.health;
          const modeLabel = it.status.mode
            ? (MODE_RU[it.status.mode] ?? it.status.mode)
            : null;
          const shareLabel =
            it.sharePct != null && Number.isFinite(it.sharePct)
              ? `${it.sharePct.toFixed(0)}%`
              : "—";
          const sync =
            it.status.health === "online" || it.status.health === "degraded"
              ? fmtAge(it.status.last_tick_at, now)
              : "—";
          const tip = [
            healthLabel,
            modeLabel ? `режим ${modeLabel}` : null,
            `free ${fmtFree(it.freeUsdt)} USDT · доля ${shareLabel}`,
            `пинг ${fmtPing(it.status.ping_ms)} мс`,
            `синхр. ${sync}`,
            it.status.last_error ? `ошибка: ${it.status.last_error}` : null,
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <div
              key={it.id}
              role="listitem"
              className={`venue-chip health-${it.status.health}${it.skewWarn ? " is-skew" : ""}`}
              title={tip}
            >
              <span className="venue-chip-top">
                <span className={`venue-dot health-${it.status.health}`} />
                <span className="venue-name">{title}</span>
              </span>
              <span className="venue-share mono">{fmtFree(it.freeUsdt)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
