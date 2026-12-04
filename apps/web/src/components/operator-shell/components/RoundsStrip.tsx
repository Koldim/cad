import { useMemo, useState } from "react";
import type { ActiveRound, ExchangeId } from "../types";

const PHASE: Record<ActiveRound["phase"], string> = {
  veto: "ожидание",
  buy: "покупка",
  withdraw: "вывод",
  deposit: "зачисление",
  sell: "продажа",
  equalize: "выравнивание",
};

const EX: Record<ExchangeId, string> = {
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

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}ч ${m % 60}м`;
  }
  return m > 0 ? `${m}м ${r.toString().padStart(2, "0")}с` : `${r}с`;
}

type AssetGroup = {
  asset: string;
  rounds: ActiveRound[];
};

/** One chip per asset; click opens a compact detail panel. */
export function RoundsStrip(props: {
  rounds: ActiveRound[];
  /** Live net % by asset from board (optional). */
  liveNetByAsset?: Record<string, number>;
  now?: number;
}) {
  const [openAsset, setOpenAsset] = useState<string | null>(null);
  const now = props.now ?? Date.now();

  const groups = useMemo(() => {
    const map = new Map<string, ActiveRound[]>();
    for (const r of props.rounds) {
      const list = map.get(r.asset) ?? [];
      list.push(r);
      map.set(r.asset, list);
    }
    const out: AssetGroup[] = [];
    for (const [asset, rounds] of map) {
      out.push({ asset, rounds });
    }
    return out;
  }, [props.rounds]);

  if (groups.length === 0) return null;

  const open = groups.find((g) => g.asset === openAsset) ?? null;

  return (
    <>
      <div className="rounds-strip" aria-label="Круги в работе">
        {groups.map((g) => {
          const primary = g.rounds[0]!;
          const n = g.rounds.length;
          const selected = openAsset === g.asset;
          return (
            <button
              type="button"
              key={g.asset}
              className={`round-pill${selected ? " is-open" : ""}`}
              onClick={() =>
                setOpenAsset((a) => (a === g.asset ? null : g.asset))
              }
              aria-expanded={selected}
              aria-haspopup="dialog"
            >
              <strong>{g.asset}</strong>
              <em>{PHASE[primary.phase]}</em>
              {n > 1 ? <span className="round-count">{n}</span> : null}
            </button>
          );
        })}
      </div>

      {open ? (
        <div
          className="round-panel-backdrop"
          role="presentation"
          onClick={() => setOpenAsset(null)}
        >
          <div
            className="round-panel"
            role="dialog"
            aria-modal="true"
            aria-label={`${open.asset} · круги`}
            onClick={(e) => e.stopPropagation()}
          >
            <header className="round-panel-head">
              <strong>{open.asset}</strong>
              <button
                type="button"
                className="round-panel-x"
                aria-label="Закрыть"
                onClick={() => setOpenAsset(null)}
              >
                ×
              </button>
            </header>

            {props.liveNetByAsset?.[open.asset] != null ? (
              <p className="round-panel-live">
                Спред сейчас{" "}
                <span
                  className={
                    props.liveNetByAsset[open.asset]! >= 0 ? "pos" : "neg"
                  }
                >
                  {props.liveNetByAsset[open.asset]! >= 0 ? "+" : ""}
                  {props.liveNetByAsset[open.asset]!.toFixed(2)}%
                </span>
              </p>
            ) : null}

            <ul className="round-panel-list">
              {open.rounds.map((r) => (
                <li key={r.id}>
                  <div className="round-panel-route">
                    {EX[r.buy]} → {EX[r.sell]}
                  </div>
                  <div className="round-panel-meta">
                    <span>{PHASE[r.phase]}</span>
                    {r.amount_usdt != null ? (
                      <span>${Math.round(r.amount_usdt)}</span>
                    ) : null}
                    {r.started_at != null ? (
                      <span>{fmtElapsed(now - r.started_at)}</span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </>
  );
}
