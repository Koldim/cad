import type { CSSProperties } from "react";
import type { AutopilotMode } from "../types";

const LABELS: Record<AutopilotMode, { title: string; sub: string; ring: string }> = {
  off: { title: "Выкл", sub: "остановлен", ring: "var(--off)" },
  advise: { title: "Слушает", sub: "подсказки", ring: "var(--listen)" },
  armed: { title: "Авто", sub: "в работе", ring: "var(--armed)" },
  halt: { title: "Стоп", sub: "авария", ring: "var(--bad)" },
};

export function PowerControl(props: {
  mode: AutopilotMode;
  observingN: number;
  onToggle: () => void;
  onObservingClick: () => void;
}) {
  const meta = LABELS[props.mode];
  const pct = props.mode === "armed" || props.mode === "advise" ? 100 : 0;

  return (
    <>
      <div
        className="power-wrap"
        style={
          {
            "--session-pct": pct,
            "--ring-color": meta.ring,
          } as CSSProperties
        }
      >
        <div className="ring" aria-hidden />
        <button
          type="button"
          className="power"
          data-state={props.mode}
          onClick={props.onToggle}
          aria-label={`Автопилот: ${meta.title}`}
        >
          <span className="power-label">{meta.title}</span>
          <span className="power-sub">{meta.sub}</span>
        </button>
      </div>
      <button
        type="button"
        className="observe-link"
        onClick={props.onObservingClick}
        disabled={props.mode === "off"}
      >
        {props.mode === "off"
          ? "—"
          : props.observingN > 0
            ? `Наблюдаем ${props.observingN} ${pairWord(props.observingN)}`
            : "Наблюдаем · нет пар"}
      </button>
    </>
  );
}

function pairWord(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return "пару";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "пары";
  return "пар";
}
