import type { EqualizePlanView, EqualizeProgressView } from "../../../lib/autopilotApi";

const STATUS_RU: Record<string, string> = {
  shadow: "план",
  planned: "ждём отправки",
  sent: "в пути",
  credited: "зачислено",
  failed: "ошибка",
};

function shortAddr(a: string | null | undefined): string {
  if (!a) return "—";
  if (a.length <= 14) return a;
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export function EqualizeProgress(props: {
  plan: EqualizePlanView | null;
  progress: EqualizeProgressView | null;
  message?: string;
  busy?: boolean;
  onRefresh: () => void;
  onExecuteLive?: () => void;
}) {
  const plan = props.plan;
  const p = props.progress;
  if (!plan) return null;

  const total = p?.total ?? plan.legs.length;
  const done = p?.done ?? 0;
  const failed = p?.failed ?? 0;
  const waiting = p?.waiting ?? total;
  const feeSpent = p?.fee_spent_usdt ?? 0;
  const feeEst = p?.fee_est_usdt ?? plan.est_fee_usdt ?? 0;
  const pct =
    total > 0
      ? Math.round(((done + failed * 0.5) / total) * 100)
      : plan.skipped_reason
        ? 100
        : 0;
  const mode = plan.shadow ? "shadow" : "live";
  const blocked = plan.legs.filter((l) => l.block_reason).length;
  const allReady =
    plan.legs.length > 0 &&
    plan.legs.every((l) => l.address_ok && l.proven && !l.block_reason);
  const canLive =
    !!props.onExecuteLive &&
    plan.shadow !== false &&
    allReady &&
    !props.busy;

  return (
    <div className="eq-progress" aria-live="polite">
      <div className="eq-progress-head">
        <span>
          Выравнивание · {mode}
          {total > 0 ? ` · ${done}/${total}` : ""}
        </span>
        <button type="button" className="eq-progress-refresh" onClick={props.onRefresh}>
          обновить
        </button>
      </div>

      <div className="eq-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div
          className={`eq-bar-fill${failed > 0 || blocked > 0 ? " warn" : ""}${done === total && total > 0 ? " ok" : ""}`}
          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
        />
      </div>

      <p className="eq-progress-meta">
        {plan.skipped_reason
          ? plan.skipped_reason
          : total === 0
            ? "уже ровно"
            : `ждём ${waiting} · ок ${done}${failed ? ` · ошибка ${failed}` : ""}${blocked ? ` · блок ${blocked}` : ""}`}
        {" · "}
        комиссия {feeSpent > 0 ? `~$${feeSpent.toFixed(2)}` : "—"}
        {feeEst > 0 ? ` / est $${feeEst.toFixed(2)}` : ""}
      </p>

      {props.message ? <p className="eq-progress-msg">{props.message}</p> : null}

      {plan.legs.length > 0 ? (
        <ul className="eq-legs">
          {plan.legs.map((leg, i) => (
            <li key={`${leg.from}-${leg.to}-${i}`} className={`eq-leg eq-leg-${leg.status}`}>
              <div className="eq-leg-main">
                <span className="eq-leg-route">
                  {leg.from} → {leg.to}
                </span>
                <span className="eq-leg-amt">${leg.amount_usdt.toFixed(2)}</span>
                <span className="eq-leg-net">{leg.network}</span>
                <span className="eq-leg-fee">
                  {leg.fee_usdt != null ? `$${leg.fee_usdt.toFixed(2)}` : "fee?"}
                </span>
                <span className="eq-leg-st">{STATUS_RU[leg.status] ?? leg.status}</span>
              </div>
              <div className="eq-leg-addr">
                <span title={leg.dest_address ?? undefined}>
                  {shortAddr(leg.dest_address)}
                </span>
                {leg.proven ? (
                  <em className="eq-ok">proven</em>
                ) : (
                  <em className="eq-bad">нет WL</em>
                )}
                {leg.block_reason ? (
                  <em className="eq-bad">{leg.block_reason}</em>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {canLive ? (
        <button
          type="button"
          className="eq-live-btn"
          disabled={props.busy}
          onClick={props.onExecuteLive}
        >
          Отправить live (только proven)
        </button>
      ) : null}

      {plan.shadow !== false && plan.legs.length > 0 && !allReady ? (
        <p className="eq-progress-msg">
          Live заблокирован: добавь USDT-адреса dest в whitelist на source (или
          отметь proven), затем снова «Выровнять».
        </p>
      ) : null}
    </div>
  );
}
