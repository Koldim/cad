import { useEffect, useRef, useState } from "react";
import type { SpreadRow } from "@cad/shared";
import { fmtPct, fmtPrice } from "../lib/format";
import { MARKER_RU } from "../lib/i18n-ru";
import { TradeActions } from "./TradeActions";

const COLS = ["12%", "18%", "12%", "12%", "10%", "10%", "10%", "16%"] as const;
const REORDER_MS = 1500;

/**
 * Spreads table with debounced reorder: values update immediately,
 * sort order refreshes at most every REORDER_MS to avoid thrash.
 */
export function SpreadsTable({
  spreads,
  selectedId,
  onSelect,
}: {
  spreads: SpreadRow[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
}) {
  const [order, setOrder] = useState<string[]>([]);
  const dataRef = useRef(new Map<string, SpreadRow>());
  const lastReorder = useRef(0);
  const orderRef = useRef<string[]>([]);
  const [flashMap, setFlashMap] = useState<Record<string, "up" | "down">>({});
  const prevNet = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const map = new Map(spreads.map((s) => [s.id, s]));
    dataRef.current = map;
    const sortedIds = [...spreads]
      .sort((a, b) => b.interest - a.interest)
      .map((s) => s.id);

    const now = Date.now();
    const due = now - lastReorder.current >= REORDER_MS;
    const prev = orderRef.current;
    const unknown = sortedIds.some((id) => !prev.includes(id));
    const removed = prev.some((id) => !map.has(id));

    let next = prev;
    if (!prev.length || due || unknown || removed) {
      lastReorder.current = now;
      if (!prev.length || due || removed) {
        next = sortedIds;
      } else {
        next = [...prev];
        for (const id of sortedIds) {
          if (!next.includes(id)) next.push(id);
        }
        next = next.filter((id) => map.has(id));
      }
      orderRef.current = next;
      setOrder(next);
    } else {
      setOrder((o) => [...o]);
    }

    const flashes: Record<string, "up" | "down"> = {};
    for (const s of spreads) {
      const p = prevNet.current.get(s.id);
      if (p != null && s.net_pct !== p) {
        flashes[s.id] = s.net_pct > p ? "up" : "down";
      }
      prevNet.current.set(s.id, s.net_pct);
    }
    if (Object.keys(flashes).length) {
      setFlashMap(flashes);
      const t = setTimeout(() => setFlashMap({}), 900);
      return () => clearTimeout(t);
    }
  }, [spreads]);

  const rows = order
    .map((id) => dataRef.current.get(id))
    .filter((r): r is SpreadRow => !!r)
    .slice(0, 40);

  const placeholders = rows.length === 0;

  return (
    <div className="table-wrap">
      <table className="data spreads">
        <colgroup>
          {COLS.map((w, i) => (
            <col key={i} style={{ width: w }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th>Пара</th>
            <th>Маршрут</th>
            <th>Buy VWAP</th>
            <th>Sell VWAP</th>
            <th>Net %</th>
            <th>Комиссии %</th>
            <th>Метки</th>
            <th>Действия</th>
          </tr>
        </thead>
        <tbody>
          {placeholders
            ? Array.from({ length: 5 }, (_, i) => (
                <tr key={`ph-${i}`}>
                  <td className="skel">—</td>
                  <td className="skel">ожидание…</td>
                  <td className="cell-num skel">{fmtPrice(null)}</td>
                  <td className="cell-num skel">{fmtPrice(null)}</td>
                  <td className="cell-num skel">{fmtPct(null)}</td>
                  <td className="cell-num skel">{fmtPct(null)}</td>
                  <td className="skel">—</td>
                  <td className="actions-cell">
                    <TradeActions
                      buyExchange="bybit"
                      sellExchange="gate"
                      symbol="BTC/USDT"
                      disabled
                    />
                  </td>
                </tr>
              ))
            : rows.map((s) => {
                const f = flashMap[s.id];
                const rowFlash =
                  f === "up"
                    ? "row-flash-up"
                    : f === "down"
                      ? "row-flash-down"
                      : "";
                const blocked =
                  s.markers.includes("BLOCK") ||
                  s.markers.includes("INSUFFICIENT");
                return (
                  <tr
                    key={s.id}
                    className={`${rowFlash} ${selectedId === s.id ? "row-selected" : ""} ${onSelect ? "row-clickable" : ""}`}
                    onClick={() => onSelect?.(s.id)}
                  >
                    <td>{s.symbol}</td>
                    <td>
                      BUY@{s.buy_exchange} → SELL@{s.sell_exchange}
                    </td>
                    <td className="cell-num ask">{fmtPrice(s.buy_vwap)}</td>
                    <td className="cell-num bid">{fmtPrice(s.sell_vwap)}</td>
                    <td
                      className={`cell-num ${s.net_pct >= 0 ? "net-pos" : "net-neg"}`}
                    >
                      {fmtPct(s.net_pct)}
                    </td>
                    <td className="cell-num">{fmtPct(s.fees_pct)}</td>
                    <td>
                      {s.markers.map((m) => (
                        <span key={m} className={`marker marker-${m}`}>
                          {MARKER_RU[m] ?? m}
                        </span>
                      ))}
                    </td>
                    <td className="actions-cell">
                      <TradeActions
                        buyExchange={s.buy_exchange}
                        sellExchange={s.sell_exchange}
                        symbol={s.symbol}
                        disabled={blocked}
                      />
                    </td>
                  </tr>
                );
              })}
        </tbody>
      </table>
    </div>
  );
}
