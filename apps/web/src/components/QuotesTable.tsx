import { useEffect, useMemo, useRef, useState } from "react";
import { EXCHANGE_IDS, type ExchangeId, type QuoteRow } from "@cad/shared";
import { fmtAge, fmtPrice } from "../lib/format";
import { TradeActions } from "./TradeActions";

const COLS = {
  symbol: "14%",
  exchange: "12%",
  bid: "15%",
  ask: "15%",
  mid: "15%",
  age: "12%",
  actions: "17%",
} as const;

type Row = QuoteRow & { placeholder?: boolean };

/** Stable quote table: fixed layout, reserved rows, full-row soft flash. */
export function QuotesTable({
  quotes,
  reservedSymbols,
}: {
  quotes: QuoteRow[];
  reservedSymbols: string[];
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const byKey = useMemo(() => {
    const m = new Map<string, QuoteRow>();
    for (const q of quotes) m.set(q.id, q);
    return m;
  }, [quotes]);

  const orderRef = useRef<string[]>([]);

  const rows: Row[] = useMemo(() => {
    const exchanges: ExchangeId[] = [...EXCHANGE_IDS];
    const preferred: string[] = [];
    for (const sym of reservedSymbols) {
      for (const ex of exchanges) preferred.push(`${ex}:${sym}`);
    }
    const existing = new Set(orderRef.current);
    for (const id of preferred) {
      if (!existing.has(id)) {
        orderRef.current.push(id);
        existing.add(id);
      }
    }
    for (const q of quotes) {
      if (!existing.has(q.id)) {
        orderRef.current.push(q.id);
        existing.add(q.id);
      }
    }
    return orderRef.current
      .filter((id) => {
        const symbol = id.slice(id.indexOf(":") + 1);
        return reservedSymbols.includes(symbol);
      })
      .map((id) => {
        const hit = byKey.get(id);
        if (hit) return hit;
        const exchange = id.slice(0, id.indexOf(":")) as ExchangeId;
        const symbol = id.slice(id.indexOf(":") + 1);
        return {
          id,
          exchange,
          symbol,
          bid: 0,
          ask: 0,
          mid: 0,
          ts: 0,
          placeholder: true,
        };
      });
  }, [byKey, quotes, reservedSymbols]);

  const [flashMap, setFlashMap] = useState<Record<string, "up" | "down">>({});
  const prevMid = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const next: Record<string, "up" | "down"> = {};
    for (const r of rows) {
      if (r.placeholder) continue;
      const prev = prevMid.current.get(r.id);
      if (prev != null && r.mid !== prev) {
        next[r.id] = r.mid > prev ? "up" : "down";
      }
      prevMid.current.set(r.id, r.mid);
    }
    if (Object.keys(next).length) {
      setFlashMap(next);
      const t = setTimeout(() => setFlashMap({}), 900);
      return () => clearTimeout(t);
    }
  }, [rows]);

  return (
    <div className="table-wrap">
      <table className="data quotes">
        <colgroup>
          <col style={{ width: COLS.symbol }} />
          <col style={{ width: COLS.exchange }} />
          <col style={{ width: COLS.bid }} />
          <col style={{ width: COLS.ask }} />
          <col style={{ width: COLS.mid }} />
          <col style={{ width: COLS.age }} />
          <col style={{ width: COLS.actions }} />
        </colgroup>
        <thead>
          <tr>
            <th>Пара</th>
            <th>Биржа</th>
            <th>Bid</th>
            <th>Ask</th>
            <th>Mid</th>
            <th>Возраст</th>
            <th>Действия</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const f = flashMap[r.id];
            const rowFlash =
              f === "up"
                ? "row-flash-up"
                : f === "down"
                  ? "row-flash-down"
                  : "";
            return (
              <tr key={r.id} className={rowFlash}>
                <td>{r.symbol}</td>
                <td className={r.placeholder ? "skel" : ""}>{r.exchange}</td>
                <td className="bid cell-num">
                  {r.placeholder ? fmtPrice(null) : fmtPrice(r.bid)}
                </td>
                <td className="ask cell-num">
                  {r.placeholder ? fmtPrice(null) : fmtPrice(r.ask)}
                </td>
                <td className="cell-num">
                  {r.placeholder ? fmtPrice(null) : fmtPrice(r.mid)}
                </td>
                <td className="cell-num">
                  {r.placeholder ? fmtAge(null, now) : fmtAge(r.ts, now)}
                </td>
                <td className="actions-cell">
                  <TradeActions
                    buyExchange={r.exchange}
                    sellExchange={r.exchange}
                    symbol={r.symbol}
                    disabled={r.placeholder}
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
