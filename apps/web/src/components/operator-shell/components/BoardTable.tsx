import { useEffect, useMemo, useState } from "react";
import type { BoardRow } from "../types";

const EX_SHORT: Record<string, string> = {
  bybit: "Byb",
  gate: "Gat",
  bingx: "Bin",
  okx: "OKX",
  kucoin: "KuCoin",
  bitunix: "Bitunix",
  coinw: "CoinW",
  phemex: "Phemex",
  xt: "XT",
  blofin: "BloFin",
};

type Tab = "useful" | "all";

export function BoardTable(props: {
  rows: BoardRow[];
  /** Hide tab bar — only armable (observe sheet). */
  armableOnly?: boolean;
}) {
  const useful = useMemo(
    () => props.rows.filter((r) => r.armable),
    [props.rows],
  );
  const all = props.rows;

  const [tab, setTab] = useState<Tab>(() =>
    useful.length > 0 ? "useful" : "all",
  );

  // When market is quiet — land on «Все» so rows (and reasons) are visible.
  useEffect(() => {
    if (useful.length === 0 && all.length > 0 && tab === "useful") {
      setTab("all");
    }
  }, [useful.length, all.length, tab]);

  const showTabs = !props.armableOnly;
  const active: Tab = props.armableOnly ? "useful" : tab;
  const rows = active === "useful" ? useful : all;

  if (props.rows.length === 0) {
    return (
      <p className="board-empty">
        Пока нет пар с доски · парсер ещё считает
      </p>
    );
  }

  if (active === "useful" && useful.length === 0) {
    return (
      <div className="board-wrap">
        {showTabs ? (
          <BoardTabs tab={tab} onTab={setTab} usefulN={0} allN={all.length} />
        ) : null}
        <p className="board-empty">Нет полезных · смотри «Все»</p>
        {showTabs && all.length > 0 ? (
          <button
            type="button"
            className="board-switch"
            onClick={() => setTab("all")}
          >
            Показать все ({all.length})
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="board-wrap">
      {showTabs ? (
        <BoardTabs
          tab={tab}
          onTab={setTab}
          usefulN={useful.length}
          allN={all.length}
        />
      ) : null}
      <div className="board-table" role="table" aria-label="Пары">
        <div className="board-head board-head-compact" role="row">
          <span>Биржи</span>
          <span>Монета</span>
          <span>%</span>
        </div>
        {rows.map((r) => (
          <BoardLine key={r.id} row={r} muted={!r.armable} />
        ))}
      </div>
    </div>
  );
}

function BoardTabs(props: {
  tab: Tab;
  onTab: (t: Tab) => void;
  usefulN: number;
  allN: number;
}) {
  return (
    <div className="board-tabs" role="tablist" aria-label="Категории доски">
      <button
        type="button"
        role="tab"
        aria-selected={props.tab === "useful"}
        className={props.tab === "useful" ? "is-on" : undefined}
        onClick={() => props.onTab("useful")}
      >
        Полезные
        <em>{props.usefulN}</em>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={props.tab === "all"}
        className={props.tab === "all" ? "is-on" : undefined}
        onClick={() => props.onTab("all")}
        title="Топ кандидатов автопилота по all-in % (не все маршруты парсера)"
      >
        Все
        <em>{props.allN}</em>
      </button>
    </div>
  );
}

function BoardLine(props: { row: BoardRow; muted?: boolean }) {
  const r = props.row;
  const pct = `${r.net_pct >= 0 ? "+" : ""}${r.net_pct.toFixed(2)}`;
  const showWhy = Boolean(r.why && !r.armable);
  return (
    <div
      className={`board-row board-row-compact${props.muted ? " muted" : ""}${r.armable ? " take" : ""}${showWhy ? " has-why" : ""}`}
      role="row"
      title={
        r.tip
          ? r.tip
          : r.why
            ? r.why
            : `${r.buy}→${r.sell} · AES ${Math.round(r.aes)}`
      }
    >
      <span className="board-ex">
        {EX_SHORT[r.buy] ?? r.buy.slice(0, 3)}→
        {EX_SHORT[r.sell] ?? r.sell.slice(0, 3)}
      </span>
      <span className="board-coin-cell">
        <span className="board-coin">{r.asset}</span>
        {showWhy ? <span className="board-why-red">{r.why}</span> : null}
      </span>
      <span className={`board-pct${r.net_pct >= 0 ? " pos" : " neg"}`}>
        {pct}
      </span>
    </div>
  );
}
