import { useEffect, useMemo, useState } from "react";
import type { ExchangeId, WhitelistPending } from "../types";

const EX: Record<string, string> = {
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

const EX_ORDER: ExchangeId[] = [
  "okx",
  "bybit",
  "bingx",
  "gate",
  "bitunix",
  "coinw",
  "phemex",
  "xt",
  "blofin",
];

function label(ex: string): string {
  return EX[ex] ?? ex;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pending CEX whitelist grouped by venue where the operator must add addresses.
 * Yellow tab = still to add; green = all done this session for that venue.
 */
export function WhitelistPanel(props: {
  items: WhitelistPending[];
  onAdded: (id: string) => void;
  onAddedBatch: (ids: string[]) => void;
}) {
  const byVenue = useMemo(() => {
    const map = new Map<string, WhitelistPending[]>();
    for (const w of props.items) {
      const key = w.add_on;
      const list = map.get(key);
      if (list) list.push(w);
      else map.set(key, [w]);
    }
    for (const list of map.values()) {
      list.sort((a, b) =>
        a.asset === b.asset
          ? a.network.localeCompare(b.network)
          : a.asset.localeCompare(b.asset),
      );
    }
    return map;
  }, [props.items]);

  /** Venues finished in this sheet session (stay as green tabs). */
  const [cleared, setCleared] = useState<string[]>([]);
  const [tab, setTab] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // If server re-queues a venue, drop green so yellow returns.
  useEffect(() => {
    setCleared((prev) => {
      const next = prev.filter((k) => !byVenue.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [byVenue]);

  const tabs = useMemo(() => {
    const needKeys = [...byVenue.keys()].sort((a, b) => {
      const ia = EX_ORDER.indexOf(a as ExchangeId);
      const ib = EX_ORDER.indexOf(b as ExchangeId);
      const sa = ia === -1 ? 999 : ia;
      const sb = ib === -1 ? 999 : ib;
      return sa !== sb ? sa - sb : a.localeCompare(b);
    });
    const doneKeys = cleared
      .filter((k) => !byVenue.has(k))
      .sort((a, b) => {
        const ia = EX_ORDER.indexOf(a as ExchangeId);
        const ib = EX_ORDER.indexOf(b as ExchangeId);
        const sa = ia === -1 ? 999 : ia;
        const sb = ib === -1 ? 999 : ib;
        return sa !== sb ? sa - sb : a.localeCompare(b);
      });
    return [
      ...needKeys.map((ex) => ({
        ex,
        status: "need" as const,
        n: byVenue.get(ex)!.length,
      })),
      ...doneKeys.map((ex) => ({ ex, status: "done" as const, n: 0 })),
    ];
  }, [byVenue, cleared]);

  useEffect(() => {
    if (tabs.length === 0) {
      setTab(null);
      return;
    }
    if (tab == null || !tabs.some((t) => t.ex === tab)) {
      const firstNeed = tabs.find((t) => t.status === "need");
      setTab((firstNeed ?? tabs[0]).ex);
    }
  }, [tabs, tab]);

  const activeItems = tab ? (byVenue.get(tab) ?? []) : [];
  const activeStatus = tabs.find((t) => t.ex === tab)?.status ?? "need";

  const markVenueDone = (ex: string) => {
    setCleared((prev) => (prev.includes(ex) ? prev : [...prev, ex]));
  };

  if (props.items.length === 0 && cleared.length === 0) {
    return <p className="board-empty">Нечего добавлять</p>;
  }

  if (props.items.length === 0 && cleared.length > 0) {
    return (
      <p className="board-empty wl-all-done">
        Все адреса отмечены · можно закрыть
      </p>
    );
  }

  return (
    <div className="wl-panel">
      <div className="wl-tabs" role="tablist" aria-label="Биржа куда добавить">
        {tabs.map((t) => (
          <button
            key={t.ex}
            type="button"
            role="tab"
            aria-selected={tab === t.ex}
            className={`wl-tab${tab === t.ex ? " active" : ""} wl-tab-${t.status}`}
            onClick={() => setTab(t.ex)}
          >
            <span
              className={`wl-dot wl-dot-${t.status}`}
              aria-label={t.status === "need" ? "нужно добавить" : "всё добавлено"}
            />
            <span className="wl-tab-name">{label(t.ex)}</span>
            {t.status === "need" ? (
              <em className="wl-tab-n">{t.n}</em>
            ) : (
              <em className="wl-tab-n done">✓</em>
            )}
          </button>
        ))}
      </div>

      {tab == null ? null : activeStatus === "done" || activeItems.length === 0 ? (
        <p className="board-empty wl-venue-done">
          На {label(tab)} всё добавлено
        </p>
      ) : (
        <>
          <p className="wl-batch-hint">
            Открой Address Book на <strong>{label(tab)}</strong> (USDT) и добавь
            пачкой · {activeItems.length} адр. Сеть не подменять.
          </p>
          <div className="wl-batch-bar">
            <button
              type="button"
              className="primary"
              onClick={() => {
                const ids = activeItems.map((w) => w.id);
                props.onAddedBatch(ids);
                markVenueDone(tab);
              }}
            >
              Готово все на {label(tab)}
            </button>
          </div>
          <ul className="wl-list">
            {activeItems.map((w) => (
              <li key={w.id} className="wl-item">
                <div className="wl-meta">
                  <strong>
                    {w.asset}
                    <span>
                      {" "}
                      → {label(w.dest)} · {w.network}
                    </span>
                  </strong>
                  <div className="wl-copy">
                    <span className="wl-label">Адрес</span>
                    <button
                      type="button"
                      className="wl-addr-btn"
                      title="Скопировать адрес"
                      onClick={() => {
                        void copyText(w.address).then((ok) => {
                          if (ok) {
                            setCopiedId(w.id);
                            window.setTimeout(() => setCopiedId(null), 1200);
                          }
                        });
                      }}
                    >
                      <code className="wl-addr">{w.address}</code>
                      <span className="wl-copy-hint">
                        {copiedId === w.id ? "скопировано" : "копировать"}
                      </span>
                    </button>
                    {w.tag ? (
                      <>
                        <span className="wl-label">MEMO / tag</span>
                        <button
                          type="button"
                          className="wl-addr-btn"
                          title="Скопировать MEMO"
                          onClick={() => {
                            void copyText(w.tag!).then((ok) => {
                              if (ok) {
                                setCopiedId(`${w.id}:tag`);
                                window.setTimeout(() => setCopiedId(null), 1200);
                              }
                            });
                          }}
                        >
                          <code className="wl-tag">{w.tag}</code>
                          <span className="wl-copy-hint">
                            {copiedId === `${w.id}:tag`
                              ? "скопировано"
                              : "копировать"}
                          </span>
                        </button>
                      </>
                    ) : (
                      <span className="wl-hint">
                        без MEMO (если биржа не просит)
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    props.onAdded(w.id);
                    if (activeItems.length <= 1) markVenueDone(tab);
                  }}
                >
                  Готово
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
