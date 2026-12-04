import { useEffect, useMemo, useRef, useState } from "react";
import type {
  BalancesAggregate,
  ExchangeId,
  ExchangeStatus,
  ExecutedTrade,
  GasRow,
  PairCategoryFilter,
  SnapshotMessage,
  SpreadRow,
  TrustStatsBundle,
  WalletAssetStatus,
  WsServerMessage,
} from "@cad/shared";
import {
  DEFAULT_ROUTE_MAX_FEE_USDT,
  EQUALIZE_EXCHANGES,
  EXCHANGE_IDS,
  PAIR_CATEGORY_LABEL_RU,
  applyBoardInventoryToNet,
  applyWithdrawFeeToSpread,
  emptyBalancesPlaceholder,
  enrichSpreadMarkers,
  estimateBoardRebalanceFee,
  inventorySkewPct,
  pickTopPriorityIds,
  pickTransferRoute,
  scoreClickPriority,
  scoreSignalTrust,
  symbolMatchesCategory,
  tokenBaseFromSymbol,
  walletKey,
} from "@cad/shared";
import { useGatewayWs } from "../hooks/useGatewayWs";
import {
  loadAlertEnabled,
  saveAlertEnabled,
  useSpreadAlerts,
} from "../hooks/useSpreadAlerts";
import { useThresholdEpisodes } from "../hooks/useThresholdEpisodes";
import { unlockAlertAudio } from "../lib/alertChime";
import { fetchTrustStats } from "../lib/analyticsApi";
import { gatewayHttp, gatewayWs } from "../lib/apiBase";
import { EXCHANGE_RU } from "../lib/i18n-ru";
import { asLocale, t, type Locale } from "../lib/i18n";
import { isExecutableSpread, isRouteOkMarkers } from "../lib/markers";
import { ActiveTradePanel } from "./ActiveTradePanel";
import { AnalysisDrawer, AnalysisFab } from "./AnalysisDrawer";
import { AutopilotFab } from "./AutopilotFab";
import { BalancePanel } from "./BalancePanel";
import { ProcessTray } from "./ProcessTray";
import { BubbleBoard } from "./BubbleBoard";
import { GuidedRoundWizard } from "./GuidedRoundWizard";
import { SpreadSidebar } from "./SpreadSidebar";
import { ToolbarDropdown } from "./ToolbarDropdown";
import { VenueStrip } from "./VenueStrip";
import { Midas2VenueStrip } from "./Midas2VenueStrip";
import {
  fetchMidas2Float,
  fetchMidas2FloatRisk,
  fetchMidas2Kpi,
  type Midas2FloatRiskStatus,
  type Midas2FloatStatus,
  type Midas2KpiStatus,
} from "../lib/autopilotApi";
import "./dashboard.css";

type BoardQualityFilter = "all" | "route_ok" | "clear";

const CATEGORY_FILTERS: PairCategoryFilter[] = [
  "all",
  "majors",
  "alts",
  "memes",
];

const WS_URL = gatewayWs();
const API = gatewayHttp();

const FALLBACK: Record<ExchangeId, ExchangeStatus> = {
  bybit: {
    id: "bybit",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  gate: {
    id: "gate",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  bingx: {
    id: "bingx",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  okx: {
    id: "okx",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  kucoin: {
    id: "kucoin",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  bitunix: {
    id: "bitunix",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  coinw: {
    id: "coinw",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  phemex: {
    id: "phemex",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  xt: {
    id: "xt",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
  blofin: {
    id: "blofin",
    health: "down",
    ping_ms: null,
    last_tick_at: null,
    last_error: "нет данных",
  },
};

export default function Dashboard({
  accessToken,
  locale = "ru",
}: {
  userEmail?: string;
  userRole?: string;
  accessToken?: string | null;
  locale?: Locale;
}) {
  const [exchanges, setExchanges] = useState<ExchangeStatus[]>(
    EXCHANGE_IDS.map((id) => FALLBACK[id]),
  );
  const [spreads, setSpreads] = useState<SpreadRow[]>([]);
  const [balances, setBalances] = useState<BalancesAggregate>(() =>
    emptyBalancesPlaceholder(500, "fixed"),
  );
  const [gas, setGas] = useState<GasRow[]>([]);
  const [wallets, setWallets] = useState<WalletAssetStatus[]>([]);
  const [balStaleBlocks, setBalStaleBlocks] = useState(false);
  const [liveGo, setLiveGo] = useState(false);
  const [smokeMaxUsdt, setSmokeMaxUsdt] = useState(50);
  const lastKnown = useRef({
    exchanges: EXCHANGE_IDS.map((id) => FALLBACK[id]),
    spreads: [] as SpreadRow[],
    balances: emptyBalancesPlaceholder(500, "fixed"),
    gas: [] as GasRow[],
    wallets: [] as WalletAssetStatus[],
  });

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  /** MIDAS 2.0 float tiles; null → show legacy VenueStrip. */
  const [midas2Float, setMidas2Float] = useState<Midas2FloatStatus | null>(
    null,
  );
  const [midas2Risk, setMidas2Risk] = useState<Midas2FloatRiskStatus | null>(
    null,
  );
  const [midas2Kpi, setMidas2Kpi] = useState<Midas2KpiStatus | null>(null);
  const [showLegacyVenues, setShowLegacyVenues] = useState(false);
  const [minNet, setMinNet] = useState(0.2);
  const [alertEnabled, setAlertEnabled] = useState(loadAlertEnabled);
  /** Default: only spreads with known open network (not market noise). */
  const [boardQuality, setBoardQuality] =
    useState<BoardQualityFilter>("route_ok");
  const [exFilter, setExFilter] = useState<Record<ExchangeId, boolean>>({
    bybit: true,
    gate: true,
    bingx: true,
    okx: true,
    kucoin: true,
    bitunix: true,
    coinw: true,
    phemex: true,
    xt: true,
    blofin: true,
  });
  const [category, setCategory] = useState<PairCategoryFilter>("all");
  const [analysisOpen, setAnalysisOpen] = useState(false);
  const [trustStats, setTrustStats] = useState<TrustStatsBundle | null>(null);
  const [activeTrade, setActiveTrade] = useState<ExecutedTrade | null>(null);
  const [tradeBusy, setTradeBusy] = useState(false);
  /** Guided wizard: id + last-known snapshot for live sync / stale detection */
  const [guidedId, setGuidedId] = useState<string | null>(null);
  const [guidedFallback, setGuidedFallback] = useState<SpreadRow | null>(null);

  useEffect(() => {
    if (!accessToken) {
      setMidas2Float(null);
      setMidas2Risk(null);
      setMidas2Kpi(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      const [floatR, riskR, kpiR] = await Promise.allSettled([
        fetchMidas2Float(accessToken),
        fetchMidas2FloatRisk(accessToken),
        fetchMidas2Kpi(accessToken),
      ]);
      if (cancelled) return;
      if (floatR.status === "fulfilled") setMidas2Float(floatR.value);
      else setMidas2Float(null);
      if (riskR.status === "fulfilled") setMidas2Risk(riskR.value);
      else setMidas2Risk(null);
      if (kpiR.status === "fulfilled") setMidas2Kpi(kpiR.value);
      else setMidas2Kpi(null);
    };
    void load();
    const id = window.setInterval(load, 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [accessToken]);

  const { status, clockOffsetMs } = useGatewayWs(WS_URL, {
    accessToken,
    onMessage: (msg: WsServerMessage) => {
      if (msg.type === "snapshot") {
        applySnapshot(msg);
        return;
      }
      if (msg.type !== "delta") return;

      for (const op of msg.ops) {
        if (op.entity === "trade" && op.op === "upsert") {
          setActiveTrade(op.data);
        } else if (op.entity === "trade" && op.op === "remove") {
          setActiveTrade(null);
        }
      }

      setExchanges((prev) => {
        const map = new Map(prev.map((e) => [e.id, e]));
        for (const op of msg.ops) {
          if (op.entity === "exchange" && op.op === "upsert") {
            map.set(op.id as ExchangeId, op.data);
          }
        }
        const next = EXCHANGE_IDS.map((id) => map.get(id) ?? FALLBACK[id]);
        lastKnown.current.exchanges = next;
        return next;
      });

      setSpreads((prev) => {
        const map = new Map(prev.map((s) => [s.id, s]));
        for (const op of msg.ops) {
          if (op.entity === "spread" && op.op === "upsert") {
            map.set(op.id, op.data);
          } else if (op.entity === "spread" && op.op === "remove") {
            map.delete(op.id);
          }
        }
        const next = [...map.values()];
        lastKnown.current.spreads = next;
        return next;
      });

      for (const op of msg.ops) {
        if (op.entity === "balances" && op.op === "upsert" && op.id === "aggregate") {
          setBalances(op.data);
          lastKnown.current.balances = op.data;
        }
        if (op.entity === "gas" && op.op === "upsert") {
          setGas((prev) => {
            const map = new Map(prev.map((g) => [g.chain, g]));
            map.set(op.data.chain, op.data);
            const next = [...map.values()];
            lastKnown.current.gas = next;
            return next;
          });
        }
        if (op.entity === "wallet" && op.op === "upsert") {
          setWallets((prev) => {
            const map = new Map(
              prev.map((w) => [walletKey(w.exchange, w.asset), w]),
            );
            map.set(op.id, op.data);
            const next = [...map.values()];
            lastKnown.current.wallets = next;
            return next;
          });
        } else if (op.entity === "wallet" && op.op === "remove") {
          setWallets((prev) => {
            const next = prev.filter(
              (w) => walletKey(w.exchange, w.asset) !== op.id,
            );
            lastKnown.current.wallets = next;
            return next;
          });
        }
      }
    },
  });

  function applySnapshot(msg: SnapshotMessage) {
    const ex = EXCHANGE_IDS.map(
      (id) => msg.exchanges.find((e) => e.id === id) ?? FALLBACK[id],
    );
    setExchanges(ex);
    setSpreads(msg.spreads as SpreadRow[]);
    setBalances(msg.balances);
    setActiveTrade(msg.active_trade ?? null);
    const gasRows = (msg.gas ?? []) as GasRow[];
    setGas(gasRows);
    const walletRows = (msg.wallets ?? []) as WalletAssetStatus[];
    setWallets(walletRows);
    lastKnown.current = {
      exchanges: ex,
      spreads: msg.spreads as SpreadRow[],
      balances: msg.balances,
      gas: gasRows,
      wallets: walletRows,
    };
  }

  useEffect(() => {
    if (status === "reconnecting" || status === "disconnected") {
      setExchanges(lastKnown.current.exchanges);
      setSpreads(lastKnown.current.spreads);
      setBalances(lastKnown.current.balances);
      setGas(lastKnown.current.gas);
      setWallets(lastKnown.current.wallets);
    }
  }, [status]);

  useEffect(() => {
    const headers: HeadersInit = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    void fetch(`${API}/api/runtime-flags`, { credentials: "include", headers })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          d: {
            bal_stale_blocks?: boolean;
            live_go?: boolean;
            smoke_max_notional_usdt?: number;
          } | null,
        ) => {
          if (!d) return;
          setBalStaleBlocks(!!d.bal_stale_blocks);
          setLiveGo(d.live_go === true);
          if (
            typeof d.smoke_max_notional_usdt === "number" &&
            Number.isFinite(d.smoke_max_notional_usdt)
          ) {
            setSmokeMaxUsdt(d.smoke_max_notional_usdt);
          }
        },
      )
      .catch(() => undefined);
  }, [accessToken]);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void fetchTrustStats(accessToken)
        .then((r) => {
          if (!cancelled) setTrustStats(r.stats);
        })
        .catch(() => undefined);
    };
    load();
    const t = window.setInterval(load, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, [accessToken]);

  const gasHigh = useMemo(
    () => gas.some((g) => g.high && !g.stale),
    [gas],
  );

  const walletMap = useMemo(() => {
    const m = new Map<string, WalletAssetStatus>();
    for (const w of wallets) m.set(walletKey(w.exchange, w.asset), w);
    return m;
  }, [wallets]);

  const enriched = useMemo(() => {
    const freeByExchange: Partial<Record<ExchangeId, number>> = {};
    const usdtWallets: Partial<
      Record<ExchangeId, WalletAssetStatus | null | undefined>
    > = {};
    for (const ex of EXCHANGE_IDS) {
      freeByExchange[ex] = balances.exchanges[ex]?.free_usdt ?? 0;
      usdtWallets[ex] = walletMap.get(walletKey(ex, "USDT"));
    }

    const rows = spreads.map((s) => {
      const asset = tokenBaseFromSymbol(s.symbol);
      const transfer = pickTransferRoute({
        asset,
        buyExchange: s.buy_exchange,
        sellExchange: s.sell_exchange,
        buyWallet: walletMap.get(walletKey(s.buy_exchange, asset)),
        sellWallet: walletMap.get(walletKey(s.sell_exchange, asset)),
        priceUsdt: s.buy_vwap,
        notionalUsdt: s.notional_usdt,
        maxFeeUsdt: DEFAULT_ROUTE_MAX_FEE_USDT,
      });
      const feeAdj = applyWithdrawFeeToSpread({
        netPct: s.net_pct,
        feesPct: s.fees_pct,
        notionalUsdt: s.notional_usdt,
        withdrawFeeUsdt: transfer.ok ? transfer.fee_usdt : null,
      });
      const invEst = estimateBoardRebalanceFee({
        buyExchange: s.buy_exchange,
        notionalUsdt: s.notional_usdt,
        freeByExchange,
        usdtWallets,
      });
      const invAdj = applyBoardInventoryToNet({
        netPct: feeAdj.net_pct,
        feesPct: feeAdj.fees_pct,
        notionalUsdt: s.notional_usdt,
        estimate: invEst,
      });
      const next = {
        ...s,
        net_pct: invAdj.net_pct,
        fees_pct: invAdj.fees_pct,
        withdraw_fee_usdt: feeAdj.withdraw_fee_usdt,
        fee_source: feeAdj.fee_source,
        rebalance_fee_usdt: invAdj.rebalance_fee_usdt,
        inventory_coverage: invAdj.inventory_coverage,
        transfer,
      };
      const markers = enrichSpreadMarkers(next, {
        balances,
        balStaleBlocks,
        gasHigh,
        transfer,
        withdrawUnknown:
          transfer.reason === "unknown" || transfer.reason === "stale",
      });
      let interest = s.interest - (gasHigh ? 0.35 : 0);
      if (!transfer.ok) interest -= 0.8;
      if (feeAdj.fee_source === "wallet") {
        interest -= Math.max(0, s.net_pct - feeAdj.net_pct) * 0.15;
      }
      if (
        invAdj.rebalance_fee_usdt != null &&
        invAdj.rebalance_fee_usdt > 0 &&
        s.notional_usdt > 0
      ) {
        interest -= (invAdj.rebalance_fee_usdt / s.notional_usdt) * 100 * 0.15;
      }
      if (invAdj.inventory_coverage === "insufficient") interest -= 1.2;
      if (invAdj.inventory_coverage === "fee_unknown") interest -= 0.5;

      const withMarkers = { ...next, markers, interest };
      const routeOk =
        isRouteOkMarkers(markers) && transfer?.ok === true;
      const executable = isExecutableSpread(withMarkers);
      const trust = scoreSignalTrust({
        markers,
        thin: withMarkers.thin,
        stale: withMarkers.stale,
        net_pct: withMarkers.net_pct,
        age_band: null,
        asset: tokenBaseFromSymbol(withMarkers.symbol),
        buy_exchange: withMarkers.buy_exchange,
        sell_exchange: withMarkers.sell_exchange,
        stats: trustStats,
      });
      const priority = scoreClickPriority({
        trust,
        netPct: withMarkers.net_pct,
        minNetPct: minNet,
        executable,
        routeOk,
        inventoryCoverage: invAdj.inventory_coverage,
        thin: withMarkers.thin,
        markers,
      });
      // Bigger bubble ≈ click sooner among executable set.
      if (priority.eligible) {
        interest += (priority.score / 100) * 2.8;
      } else {
        interest -= 0.35;
      }

      return {
        ...withMarkers,
        interest,
        priority_score: priority.score,
        priority_reasons: priority.reasons,
        priority_rank: null as number | null,
      };
    });

    const ranks = pickTopPriorityIds(
      rows.map((r) => ({
        id: r.id,
        priority: {
          score: r.priority_score ?? 0,
          reasons: r.priority_reasons ?? [],
          eligible: isExecutableSpread(r) && r.net_pct + 1e-9 >= minNet,
        },
      })),
      3,
    );

    return rows.map((r) => ({
      ...r,
      priority_rank: ranks.get(r.id) ?? null,
    }));
  }, [
    spreads,
    balances,
    balStaleBlocks,
    gasHigh,
    walletMap,
    trustStats,
    minNet,
  ]);

  const passesQuality = (s: SpreadRow) => {
    if (boardQuality === "clear") return isExecutableSpread(s);
    if (boardQuality === "route_ok") {
      return isRouteOkMarkers(s.markers) && s.transfer?.ok === true;
    }
    return true;
  };

  const filtered = useMemo(() => {
    const list = enriched.filter((s) => {
      if (s.net_pct < minNet) return false;
      if (!passesQuality(s)) return false;
      if (!exFilter[s.buy_exchange] || !exFilter[s.sell_exchange]) return false;
      if (!symbolMatchesCategory(s.symbol, category)) return false;
      return true;
    });
    // Prefer priority among equals of interest; keep interest as primary size driver.
    list.sort((a, b) => {
      const dInt = b.interest - a.interest;
      if (Math.abs(dInt) > 1e-6) return dInt;
      return (b.priority_score ?? 0) - (a.priority_score ?? 0);
    });
    return list;
  }, [enriched, minNet, boardQuality, exFilter, category]);

  /** Episodes vs board minNet — only among filtered (visible) spreads. */
  const episodes = useThresholdEpisodes(filtered, minNet);

  /** Alert pool: same filters as board; threshold = minNet (one source of truth). */
  const alertCandidates = useMemo(() => {
    return enriched.filter((s) => {
      if (!passesQuality(s)) return false;
      if (!exFilter[s.buy_exchange] || !exFilter[s.sell_exchange]) return false;
      if (!symbolMatchesCategory(s.symbol, category)) return false;
      return true;
    });
  }, [enriched, boardQuality, exFilter, category]);

  useSpreadAlerts(alertCandidates, {
    enabled: alertEnabled,
    fromPct: minNet,
  });

  const exFilterSummary = useMemo(() => {
    const on = EXCHANGE_IDS.filter((id) => exFilter[id]);
    if (on.length === EXCHANGE_IDS.length) return `${on.length}/${EXCHANGE_IDS.length}`;
    if (on.length === 0) return "0";
    if (on.length <= 2) {
      return on.map((id) => EXCHANGE_RU[id] ?? id).join("+");
    }
    return `${on.length}/${EXCHANGE_IDS.length}`;
  }, [exFilter]);

  const venueItems = useMemo(() => {
    const freeMap = Object.fromEntries(
      EQUALIZE_EXCHANGES.map((ex) => [
        ex,
        balances.exchanges[ex]?.free_usdt ?? 0,
      ]),
    ) as Record<(typeof EQUALIZE_EXCHANGES)[number], number>;
    const total = EQUALIZE_EXCHANGES.reduce((s, ex) => s + freeMap[ex], 0);
    const skew = inventorySkewPct(freeMap);
    return {
      skew,
      items: EXCHANGE_IDS.map((id) => {
        const sharePct =
          total > 0 && id in freeMap
            ? (freeMap[id as (typeof EQUALIZE_EXCHANGES)[number]] / total) * 100
            : null;
        const skewWarn =
          skew != null && skew > 12 && sharePct != null
            ? Math.abs(sharePct - 100 / EQUALIZE_EXCHANGES.length) > 12 / 2
            : false;
        return {
          id,
          status: exchanges.find((e) => e.id === id) ?? FALLBACK[id],
          sharePct,
          freeUsdt:
            id in freeMap
              ? freeMap[id as (typeof EQUALIZE_EXCHANGES)[number]]
              : null,
          skewWarn,
        };
      }),
    };
  }, [balances, exchanges]);

  const bestNetPct = useMemo(
    () =>
      enriched.length
        ? Math.max(...enriched.map((s) => s.net_pct))
        : null,
    [enriched],
  );

  const clearCount = useMemo(
    () => enriched.filter((s) => isExecutableSpread(s)).length,
    [enriched],
  );

  const routeOkCount = useMemo(
    () =>
      enriched.filter(
        (s) => isRouteOkMarkers(s.markers) && s.transfer?.ok === true,
      ).length,
    [enriched],
  );

  const unknownRouteCount = useMemo(
    () =>
      enriched.filter((s) => s.markers.includes("WITHDRAW_UNKNOWN")).length,
    [enriched],
  );

  const onlineCount = useMemo(
    () => exchanges.filter((e) => e.health === "online").length,
    [exchanges],
  );

  const formatNetPct = (n: number) =>
    `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(2)}%`;

  const selected = detailId
    ? (enriched.find((s) => s.id === detailId) ?? null)
    : null;

  const guidedLive = useMemo(
    () =>
      guidedId ? (enriched.find((s) => s.id === guidedId) ?? null) : null,
    [guidedId, enriched],
  );

  useEffect(() => {
    if (guidedLive) setGuidedFallback(guidedLive);
  }, [guidedLive]);

  const guidedSpread = guidedLive ?? guidedFallback;
  const guidedStale = Boolean(guidedId && !guidedLive && guidedFallback);

  const openGuided = (spread: SpreadRow) => {
    setGuidedId(spread.id);
    setGuidedFallback(spread);
    setSelectedId(null);
    setDetailId(null);
  };

  const loc = asLocale(locale);

  return (
    <div className="shell">
      {!analysisOpen ? (
        <AnalysisFab onClick={() => setAnalysisOpen(true)} />
      ) : null}
      {accessToken ? (
        <>
          <AutopilotFab accessToken={accessToken} />
          <ProcessTray accessToken={accessToken} />
        </>
      ) : null}
      <AnalysisDrawer
        open={analysisOpen}
        onClose={() => setAnalysisOpen(false)}
        accessToken={accessToken}
        boardMinNet={minNet}
      />
      {(status === "reconnecting" || status === "connecting") && (
        <div className="reconnect-banner" role="status">
          {t(loc, "reconnect")}
        </div>
      )}
      {/* Ages already use server-corrected now; only warn on extreme sustained skew. */}
      {Math.abs(clockOffsetMs) > 60_000 ? (
        <div className="skew-banner" role="status">
          {t(loc, "clock_skew")} · ~{Math.round(Math.abs(clockOffsetMs) / 1000)}s
        </div>
      ) : null}
      {!liveGo ? (
        <div className="smoke-banner" role="status">
          live ≤ <span className="mono">${smokeMaxUsdt}</span>
        </div>
      ) : null}

      <section className="zone zone-a-lean" aria-label="Биржи и баланс">
        <div className="zone-a-row">
          {midas2Float && !showLegacyVenues ? (
            <div className="m2-venue-wrap">
              <Midas2VenueStrip
                floatStatus={midas2Float}
                exchangeHealth={Object.fromEntries(
                  exchanges.map((e) => [e.id, e]),
                )}
                risk={midas2Risk}
                kpi={midas2Kpi}
              />
              <button
                type="button"
                className="m2-legacy-toggle"
                onClick={() => setShowLegacyVenues(true)}
              >
                {midas2Kpi?.ship?.cutover
                  ? "Rollback view v0.9"
                  : "v0.9 плашки"}
              </button>
            </div>
          ) : (
            <div className="m2-venue-wrap">
              <VenueStrip
                items={venueItems.items}
                skewPct={venueItems.skew}
                clockOffsetMs={clockOffsetMs}
              />
              {midas2Float ? (
                <button
                  type="button"
                  className="m2-legacy-toggle"
                  onClick={() => setShowLegacyVenues(false)}
                >
                  MIDAS 2.0 плашки
                </button>
              ) : null}
            </div>
          )}
          <BalancePanel
            balances={balances}
            accessToken={accessToken}
            clockOffsetMs={clockOffsetMs}
            onBalances={setBalances}
          />
        </div>
        {/* Guided rounds: ProcessTray tabs only — no inline block above board. */}
        {activeTrade && !guidedId && activeTrade.kind !== "guided" ? (
          <div style={{ marginTop: "0.65rem" }}>
            <ActiveTradePanel
              trade={activeTrade}
              accessToken={accessToken}
              busy={tradeBusy}
              setBusy={setTradeBusy}
              onUpdated={(t) => setActiveTrade(t)}
              onEnded={() => setActiveTrade(null)}
            />
          </div>
        ) : null}
      </section>

      <section className="zone zone-board" aria-label="Spreads">
        <div className="board-feed-strip mono" aria-live="polite">
          <span
            className={
              onlineCount === EXCHANGE_IDS.length
                ? "feed-pill is-ok"
                : "feed-pill is-warn"
            }
          >
            online {onlineCount}/{EXCHANGE_IDS.length}
          </span>
          <span
            className={clearCount > 0 ? "feed-pill is-ok" : "feed-pill"}
            title="CLEAR + открытая сеть + net&gt;0 (с добором). Бейдж «первым» — top-3 по priority"
          >
            к исполнению {clearCount}
          </span>
          <span
            className={routeOkCount > 0 ? "feed-pill is-ok" : "feed-pill"}
            title="Сеть withdraw/deposit проверена и открыта"
          >
            сеть ок {routeOkCount}
          </span>
          {unknownRouteCount > 0 ? (
            <span
              className="feed-pill is-muted"
              title="Нет свежих wallet-статусов по части пар — не блокер, если «сеть ок» > 0"
            >
              без сети {unknownRouteCount}
            </span>
          ) : null}
        </div>
        <div className="board-toolbar">
          <label className="filter-field">
            {t(loc, "category")}
            <select
              className="filter-select"
              value={category}
              onChange={(e) =>
                setCategory(e.target.value as PairCategoryFilter)
              }
              aria-label="Категория пар"
            >
              {CATEGORY_FILTERS.map((id) => (
                <option key={id} value={id}>
                  {PAIR_CATEGORY_LABEL_RU[id]}
                </option>
              ))}
            </select>
          </label>

          <div className="filter-net-cluster">
            <label className="filter-field">
              {t(loc, "min_net")}
              <input
                className="mono"
                type="number"
                step={0.05}
                min={-1}
                value={Number.isFinite(minNet) ? minNet : 0.2}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  setMinNet(Number.isFinite(n) ? n : 0);
                }}
              />
            </label>
            {minNet < 0.1 ? (
              <span
                className="filter-warn"
                role="status"
                aria-label="Ликвидность может быть нестабильной, есть риск потери прибыли и незначительного минуса"
                title="Ликвидность может быть нестабильной, есть риск потери прибыли и незначительного минуса"
              >
                <svg
                  className="filter-warn-icon"
                  viewBox="0 0 16 16"
                  width="14"
                  height="14"
                  aria-hidden="true"
                >
                  <path d="M8 1.2 15 14.2H1L8 1.2z" fill="#f0b90b" />
                  <path
                    d="M8 5.4v4.2M8 11.4v.9"
                    fill="none"
                    stroke="#0a0c0f"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </span>
            ) : null}
            <button
              type="button"
              className={`alert-toggle${alertEnabled ? " is-on" : ""}`}
              aria-pressed={alertEnabled}
              aria-label={
                alertEnabled
                  ? "Звук включён — уведомления от мин. %"
                  : "Звук выключен"
              }
              title={
                alertEnabled
                  ? `Звук при новых связках ≥ ${Number.isFinite(minNet) ? minNet : 0.2}% (тот же порог, что фильтр)`
                  : "Включить звук при новых связках ≥ мин. %"
              }
              onClick={() => {
                const on = !alertEnabled;
                setAlertEnabled(on);
                saveAlertEnabled(on);
                if (on) void unlockAlertAudio();
              }}
            >
              <svg
                viewBox="0 0 16 16"
                width="15"
                height="15"
                aria-hidden="true"
              >
                {alertEnabled ? (
                  <>
                    <path
                      d="M3.5 6.2v3.6h2.1L9.2 13V3L5.6 6.2H3.5z"
                      fill="currentColor"
                    />
                    <path
                      d="M11 5.2a3.2 3.2 0 0 1 0 5.6M12.6 3.4a5.4 5.4 0 0 1 0 9.2"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.2"
                      strokeLinecap="round"
                    />
                  </>
                ) : (
                  <>
                    <path
                      d="M3.5 6.2v3.6h2.1L9.2 13V3L5.6 6.2H3.5z"
                      fill="currentColor"
                      opacity="0.55"
                    />
                    <path
                      d="M11.2 5.5 14 11.2M14 5.5l-2.8 5.7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                    />
                  </>
                )}
              </svg>
            </button>
          </div>

          <label className="filter-field">
            {t(loc, "board_quality")}
            <select
              className="filter-select filter-select-wide"
              value={boardQuality}
              onChange={(e) =>
                setBoardQuality(e.target.value as BoardQualityFilter)
              }
            >
              <option value="all">{t(loc, "board_quality_all")}</option>
              <option value="route_ok">{t(loc, "board_quality_route")}</option>
              <option value="clear">{t(loc, "board_quality_clear")}</option>
            </select>
          </label>

          <ToolbarDropdown label="Биржи" summary={exFilterSummary}>
            <div className="tb-drop-actions">
              <button
                type="button"
                className="tb-drop-link"
                onClick={() =>
                  setExFilter(
                    Object.fromEntries(
                      EXCHANGE_IDS.map((id) => [id, true]),
                    ) as Record<ExchangeId, boolean>,
                  )
                }
              >
                Все
              </button>
              <button
                type="button"
                className="tb-drop-link"
                onClick={() =>
                  setExFilter(
                    Object.fromEntries(
                      EXCHANGE_IDS.map((id) => [id, false]),
                    ) as Record<ExchangeId, boolean>,
                  )
                }
              >
                Сбросить
              </button>
            </div>
            {EXCHANGE_IDS.map((id) => {
              const st = exchanges.find((e) => e.id === id) ?? FALLBACK[id];
              return (
                <label key={id} className="filter-check tb-drop-check">
                  <input
                    type="checkbox"
                    checked={exFilter[id]}
                    onChange={(e) =>
                      setExFilter((f) => ({ ...f, [id]: e.target.checked }))
                    }
                  />
                  <span className={`venue-dot health-${st.health}`} />
                  {EXCHANGE_RU[id] ?? id}
                </label>
              );
            })}
          </ToolbarDropdown>
        </div>

        {filtered.length === 0 ? (
          <div className="filter-empty-hint" role="status">
            {boardQuality === "clear" && clearCount === 0 ? (
              <>
                <p className="filter-empty-hint-text">
                  к исполнению 0
                  {bestNetPct != null ? (
                    <>
                      {" · "}
                      best{" "}
                      <span className="mono">{formatNetPct(bestNetPct)}</span>
                    </>
                  ) : null}
                </p>
                <button
                  type="button"
                  className="filter-empty-cta"
                  onClick={() => setBoardQuality("all")}
                >
                  все · динамика
                </button>
              </>
            ) : boardQuality === "route_ok" && routeOkCount === 0 ? (
              <>
                <p className="filter-empty-hint-text">
                  сеть известна 0 · online{" "}
                  <span className="mono">
                    {onlineCount}/{EXCHANGE_IDS.length}
                  </span>
                  {unknownRouteCount > 0 ? (
                    <>
                      {" · "}
                      без ключей видна только динамика
                    </>
                  ) : null}
                </p>
                <button
                  type="button"
                  className="filter-empty-cta"
                  onClick={() => setBoardQuality("all")}
                >
                  все · динамика
                </button>
              </>
            ) : bestNetPct != null ? (
              <p className="filter-empty-hint-text">
                best <span className="mono">{formatNetPct(bestNetPct)}</span>
                {" < "}
                <span className="mono">{formatNetPct(minNet)}</span>
              </p>
            ) : (
              <p className="filter-empty-hint-text">нет связок</p>
            )}
          </div>
        ) : null}

        <BubbleBoard
          spreads={filtered}
          episodes={episodes}
          trustStats={trustStats}
          selectedId={selectedId}
          focusedId={null}
          onSelect={(id) => setSelectedId(id)}
          onClear={() => setSelectedId(null)}
          onOpenDetail={(id) => {
            setDetailId(id);
            setSelectedId(null);
          }}
          onLaunchRound={openGuided}
        />
      </section>

      {selected ? (
        <SpreadSidebar
          spread={selected}
          balances={balances}
          wallets={wallets}
          accessToken={accessToken}
          episode={episodes.get(selected.id)}
          trustStats={trustStats}
          onClose={() => setDetailId(null)}
          onLaunchRound={() => openGuided(selected)}
        />
      ) : null}

      {guidedSpread ? (
        <GuidedRoundWizard
          spread={guidedSpread}
          spreadLive={!guidedStale}
          episode={
            guidedId ? episodes.get(guidedId) : undefined
          }
          balances={balances}
          accessToken={accessToken}
          smokeMaxUsdt={smokeMaxUsdt}
          liveTrade={
            activeTrade?.kind === "guided" ? activeTrade : null
          }
          onClose={() => {
            setGuidedId(null);
            setGuidedFallback(null);
          }}
          onOpenDetail={() => {
            if (guidedId) setDetailId(guidedId);
          }}
          onStarted={(t) => setActiveTrade(t)}
          onTradeUpdated={(t) => setActiveTrade(t)}
          onEnded={(t) => {
            setActiveTrade(t.status === "in_progress" ? t : null);
          }}
        />
      ) : null}
    </div>
  );
}
