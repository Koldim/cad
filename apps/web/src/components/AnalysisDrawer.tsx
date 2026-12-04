import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  EPISODE_END_REASON_RU,
  EXCHANGE_IDS,
  MATCH_CONFIDENCE_RU,
  ROUND_TRIP_STATUS_RU,
  TRUST_BAND_HINT_RU,
  TRUST_BAND_RU,
  scoreSignalTrust,
  type EpisodeEndReason,
  type ExchangeId,
  type MatchConfidence,
  type RoundTrip,
  type RoundTripOperatorTag,
  type SignalEpisode,
  type TrustStatsBundle,
} from "@cad/shared";
import {
  fetchAnalyticsConfig,
  fetchAnalyticsEpisodes,
  fetchAnalyticsSummary,
  fetchHealthOnline,
  fetchOutcomeRounds,
  fetchTrustStats,
  patchOutcomeRoundTag,
  saveAnalyticsConfig,
  type AnalyticsSummary,
  type HealthOnlineSummary,
} from "../lib/analyticsApi";
import {
  fetchAutopilotMetrics,
  fetchAutopilotShadow,
} from "../lib/autopilotApi";
import { EXCHANGE_RU } from "../lib/i18n-ru";
import { formatNetPct } from "../lib/format";

const TAG_OPTIONS: {
  value: RoundTripOperatorTag;
  label: string;
}[] = [
  { value: null, label: "сброс" },
  { value: "not_ours", label: "не наш" },
  { value: "partial", label: "partial" },
  { value: "reject_match", label: "отклонить матч" },
];

const TAG_RU: Record<Exclude<RoundTripOperatorTag, null>, string> = {
  not_ours: "не наш",
  partial: "partial",
  reject_match: "отклонён",
};

function median(nums: number[]): number | null {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function isPaperRound(r: RoundTrip): boolean {
  return r.match_meta?.mode === "paper";
}

function roundsSummary(list: RoundTrip[]) {
  // Economic PnL only from non-paper rounds.
  const liveish = list.filter((r) => !isPaperRound(r));
  const withPnl = liveish.filter(
    (r) => r.status === "completed" && r.pnl_usdt != null,
  );
  const wins = withPnl.filter((r) => (r.pnl_usdt ?? 0) > 0).length;
  const nets = withPnl
    .map((r) => r.fact_net_pct)
    .filter((n): n is number => n != null && Number.isFinite(n));
  const transits = list
    .map((r) => r.transit_ms)
    .filter((n): n is number => n != null && Number.isFinite(n) && n >= 0);
  const paperN = list.filter(isPaperRound).length;
  return {
    count: list.length,
    paper: paperN,
    completed: withPnl.length,
    winRate: withPnl.length ? (wins / withPnl.length) * 100 : null,
    avgNet: nets.length
      ? nets.reduce((a, b) => a + b, 0) / nets.length
      : null,
    medianTransit: median(transits),
  };
}

type PeriodKey = "24h" | "3d" | "7d" | "30d";

const PERIODS: { key: PeriodKey; label: string; ms: number }[] = [
  { key: "24h", label: "24ч", ms: 86_400_000 },
  { key: "3d", label: "3д", ms: 3 * 86_400_000 },
  { key: "7d", label: "7д", ms: 7 * 86_400_000 },
  { key: "30d", label: "30д", ms: 30 * 86_400_000 },
];

function fmtDur(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}м`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}ч ${rm}м` : `${h}ч`;
}

function fmtWhen(ts: number): string {
  try {
    return new Date(ts).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

function reasonRu(r: string | null | undefined): string {
  if (!r) return "—";
  return EPISODE_END_REASON_RU[r as EpisodeEndReason] ?? r;
}

export function AnalysisDrawer({
  open,
  onClose,
  accessToken,
  boardMinNet,
}: {
  open: boolean;
  onClose: () => void;
  accessToken?: string | null;
  boardMinNet: number;
}) {
  const [period, setPeriod] = useState<PeriodKey>("3d");
  const [buy, setBuy] = useState<"" | ExchangeId>("");
  const [sell, setSell] = useState<"" | ExchangeId>("");
  const [executableOnly, setExecutableOnly] = useState(false);
  const [includeQuarantine, setIncludeQuarantine] = useState(false);
  const [minNetFilter, setMinNetFilter] = useState<number | "">("");
  const [cfgMin, setCfgMin] = useState(0.6);
  const [cfgNotional, setCfgNotional] = useState(5000);
  const [openEps, setOpenEps] = useState(0);
  const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
  const [episodes, setEpisodes] = useState<SignalEpisode[]>([]);
  const [rounds, setRounds] = useState<RoundTrip[]>([]);
  const [roundsTotal, setRoundsTotal] = useState(0);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<SignalEpisode | null>(null);
  const [selectedRound, setSelectedRound] = useState<RoundTrip | null>(null);
  const [trustStats, setTrustStats] = useState<TrustStatsBundle | null>(null);
  const [healthOnline, setHealthOnline] = useState<HealthOnlineSummary | null>(
    null,
  );
  const [apShadow, setApShadow] = useState<
    Awaited<ReturnType<typeof fetchAutopilotShadow>>["items"]
  >([]);
  const [apXfer, setApXfer] = useState<
    Awaited<ReturnType<typeof fetchAutopilotMetrics>>["transfer_by_network"]
  >([]);
  const [tagging, setTagging] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const filters = useMemo(() => {
    const periodMs = PERIODS.find((p) => p.key === period)?.ms ?? PERIODS[1]!.ms;
    return {
      from: Date.now() - periodMs,
      buy: buy || undefined,
      sell: sell || undefined,
      executable_only: executableOnly,
      quality: includeQuarantine ? ("all" as const) : ("clean" as const),
      min_net: minNetFilter === "" ? undefined : Number(minNetFilter),
      limit: 40,
      offset: 0,
    };
  }, [period, buy, sell, executableOnly, includeQuarantine, minNetFilter]);

  const reload = useCallback(async () => {
    if (!open) return;
    setLoading(true);
    setError(null);
    try {
      const [cfg, sum, eps, rnd, trust, health, shadow, metrics] =
        await Promise.all([
          fetchAnalyticsConfig(accessToken),
          fetchAnalyticsSummary(filters, accessToken),
          fetchAnalyticsEpisodes(filters, accessToken),
          fetchOutcomeRounds(
            { from: filters.from, limit: 80 },
            accessToken,
          ).catch(() => ({ rounds: [] as RoundTrip[], total: 0 })),
          fetchTrustStats(accessToken).catch(() => null),
          fetchHealthOnline(accessToken, 24).catch(() => null),
          fetchAutopilotShadow(accessToken ?? "", 25).catch(() => ({
            items: [],
          })),
          fetchAutopilotMetrics(accessToken ?? "").catch(() => ({
            transfer_by_network: [],
          })),
        ]);
      setCfgMin(cfg.min_net_pct);
      setCfgNotional(cfg.notional_usdt);
      setOpenEps(cfg.open_episodes);
      setSummary(sum.summary);
      setEpisodes(eps.episodes);
      setHealthOnline(health);
      setTotal(eps.total);
      setRounds(rnd.rounds);
      setRoundsTotal(rnd.total);
      setApShadow(shadow.items);
      setApXfer(metrics.transfer_by_network);
      setTrustStats(trust?.stats ?? null);
      setSelectedRound((prev) =>
        prev ? (rnd.rounds.find((r) => r.id === prev.id) ?? null) : null,
      );
    } catch {
      setError("Не удалось загрузить аналитику. Проверьте gateway.");
    } finally {
      setLoading(false);
    }
  }, [open, accessToken, filters]);

  const visibleRounds = useMemo(() => {
    return rounds.filter((r) => {
      if (buy && r.buy_exchange !== buy) return false;
      if (sell && r.sell_exchange !== sell) return false;
      return true;
    });
  }, [rounds, buy, sell]);

  const roundStats = useMemo(
    () => roundsSummary(visibleRounds),
    [visibleRounds],
  );

  const onTagRound = async (tag: RoundTripOperatorTag) => {
    if (!selectedRound) return;
    setTagging(true);
    setError(null);
    try {
      await patchOutcomeRoundTag(selectedRound.id, tag, accessToken);
      setRounds((prev) =>
        prev.map((r) =>
          r.id === selectedRound.id ? { ...r, operator_tag: tag } : r,
        ),
      );
      setSelectedRound((prev) =>
        prev ? { ...prev, operator_tag: tag } : null,
      );
    } catch {
      setError("Не удалось сохранить тег круга.");
    } finally {
      setTagging(false);
    }
  };

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const onSaveCfg = async () => {
    setSaving(true);
    setError(null);
    try {
      const next = await saveAnalyticsConfig(
        { min_net_pct: cfgMin, notional_usdt: cfgNotional },
        accessToken,
      );
      setCfgMin(next.min_net_pct);
      setCfgNotional(next.notional_usdt);
      setOpenEps(next.open_episodes);
      await reload();
    } catch {
      setError("Не удалось сохранить порог сбора.");
    } finally {
      setSaving(false);
    }
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="bal-drawer-backdrop is-left"
      onClick={onClose}
      role="presentation"
    >
      <aside
        className="bal-drawer is-left analysis-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Анализ сигналов"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="bal-drawer-head">
          <div>
            <h2>Анализ</h2>
            <p className="bal-drawer-meta mono">
              эпизоды над порогом · открыто {openEps}
              {loading ? " · загрузка…" : ""}
            </p>
          </div>
          <div className="admin-actions">
            <button
              type="button"
              className="link-btn"
              disabled={loading}
              onClick={() => void reload()}
            >
              {loading ? "…" : "Обновить"}
            </button>
            <button type="button" className="link-btn" onClick={onClose}>
              Закрыть
            </button>
          </div>
        </header>

        <div className="analysis-body">
          <section className="analysis-card">
            <div className="analysis-card-title">Порог сбора (сервер)</div>
            <p className="analysis-hint">
              Не путать с фильтром доски (
              <span className="mono">{formatNetPct(boardMinNet)}</span>
              ). Сбор пишет эпизоды при net ≥ порога ниже.
            </p>
            <div className="analysis-cfg-row">
              <label>
                Мин. net %
                <input
                  className="mono"
                  type="number"
                  step="0.1"
                  min="0"
                  max="50"
                  value={cfgMin}
                  onChange={(e) => setCfgMin(Number(e.target.value))}
                />
              </label>
              <label>
                Notional $
                <input
                  className="mono"
                  type="number"
                  step="100"
                  min="100"
                  value={cfgNotional}
                  onChange={(e) => setCfgNotional(Number(e.target.value))}
                />
              </label>
              <button
                type="button"
                className="link-btn"
                disabled={saving}
                onClick={() => void onSaveCfg()}
              >
                {saving ? "…" : "Сохранить"}
              </button>
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  setCfgMin(boardMinNet);
                }}
                title="Подставить значение с доски (ещё нужно Сохранить)"
              >
                = доска
              </button>
            </div>
          </section>

          <section className="analysis-card">
            <div className="analysis-card-title">Фильтры просмотра</div>
            <div className="analysis-filters">
              <div className="analysis-period">
                {PERIODS.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`link-btn${period === p.key ? " is-on" : ""}`}
                    onClick={() => setPeriod(p.key)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <label>
                Buy
                <select
                  value={buy}
                  onChange={(e) => setBuy(e.target.value as "" | ExchangeId)}
                >
                  <option value="">все</option>
                  {EXCHANGE_IDS.map((id) => (
                    <option key={id} value={id}>
                      {EXCHANGE_RU[id]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Sell
                <select
                  value={sell}
                  onChange={(e) => setSell(e.target.value as "" | ExchangeId)}
                >
                  <option value="">все</option>
                  {EXCHANGE_IDS.map((id) => (
                    <option key={id} value={id}>
                      {EXCHANGE_RU[id]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Порог ≥
                <input
                  className="mono"
                  type="number"
                  step="0.1"
                  placeholder="любой"
                  value={minNetFilter}
                  onChange={(e) =>
                    setMinNetFilter(
                      e.target.value === "" ? "" : Number(e.target.value),
                    )
                  }
                />
              </label>
              <label className="analysis-check">
                <input
                  type="checkbox"
                  checked={executableOnly}
                  onChange={(e) => setExecutableOnly(e.target.checked)}
                />
                только executable
              </label>
              <label className="analysis-check">
                <input
                  type="checkbox"
                  checked={includeQuarantine}
                  onChange={(e) => setIncludeQuarantine(e.target.checked)}
                />
                quarantine
              </label>
              <button
                type="button"
                className="link-btn"
                onClick={() => void reload()}
              >
                Обновить
              </button>
            </div>
          </section>

          {error ? <div className="analysis-error">{error}</div> : null}
          {loading && !summary ? (
            <div className="analysis-hint">Загрузка…</div>
          ) : null}

          {summary ? (
            <>
              <section className="analysis-stats">
                <div className="stat">
                  <div className="stat-k">Эпизодов</div>
                  <div className="stat-v mono">{summary.episode_count}</div>
                </div>
                <div className="stat">
                  <div className="stat-k">Executable</div>
                  <div className="stat-v mono">
                    {summary.executable_pct.toFixed(0)}%
                  </div>
                </div>
                <div className="stat">
                  <div className="stat-k">Медиана жизни</div>
                  <div className="stat-v mono">
                    {fmtDur(summary.median_duration_ms)}
                  </div>
                </div>
                <div className="stat">
                  <div className="stat-k">Средний пик</div>
                  <div className="stat-v mono">
                    {summary.avg_peak_net_pct != null
                      ? formatNetPct(summary.avg_peak_net_pct)
                      : "—"}
                  </div>
                </div>
                <div className="stat">
                  <div className="stat-k">Online 24ч</div>
                  <div className="stat-v mono">
                    {healthOnline
                      ? healthOnline.exchanges
                          .map(
                            (e) =>
                              `${EXCHANGE_RU[e.exchange] ?? e.exchange[0]} ${e.online_pct.toFixed(0)}%`,
                          )
                          .join(" · ")
                      : "—"}
                  </div>
                </div>
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">Время над порогом</div>
                <div className="analysis-bars">
                  {summary.duration_buckets.map((b) => {
                    const max = Math.max(
                      1,
                      ...summary.duration_buckets.map((x) => x.count),
                    );
                    return (
                      <div key={b.key} className="bar-row">
                        <span className="bar-label">{b.label}</span>
                        <div className="bar-track">
                          <div
                            className="bar-fill"
                            style={{ width: `${(b.count / max) * 100}%` }}
                          />
                        </div>
                        <span className="bar-n mono">{b.count}</span>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">Autopilot shadow (AP1/AP2)</div>
                <p className="analysis-hint">
                  Кандидаты Advise без auto-start. All-in proxy на доске; armable
                  только при all-in&gt;0 и выборке latency сети. Не обещание $.
                </p>
                {apXfer.length ? (
                  <table className="analysis-table" style={{ marginBottom: 10 }}>
                    <thead>
                      <tr>
                        <th>Сеть</th>
                        <th>N</th>
                        <th>p50 wd→credit</th>
                        <th>p90</th>
                      </tr>
                    </thead>
                    <tbody>
                      {apXfer.slice(0, 8).map((x) => (
                        <tr key={x.network}>
                          <td className="mono">{x.network}</td>
                          <td className="mono">{x.n}</td>
                          <td className="mono">
                            {x.p50_ms != null
                              ? `${Math.round(x.p50_ms / 1000)}с`
                              : "—"}
                          </td>
                          <td className="mono">
                            {x.p90_ms != null
                              ? `${Math.round(x.p90_ms / 1000)}с`
                              : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="analysis-hint">
                    Пока нет transfer latency (нужны live круги с депозитом).
                  </p>
                )}
                {apShadow.length === 0 ? (
                  <p className="analysis-hint">
                    Shadow пуст — включите Advise на FAB справа внизу.
                  </p>
                ) : (
                  <table className="analysis-table">
                    <thead>
                      <tr>
                        <th>Когда</th>
                        <th>Пара</th>
                        <th>AES</th>
                        <th>All-in</th>
                      </tr>
                    </thead>
                    <tbody>
                      {apShadow.slice(0, 12).map((r) => (
                        <tr key={r.id}>
                          <td className="mono">
                            {new Date(r.created_at).toLocaleString("ru-RU", {
                              hour: "2-digit",
                              minute: "2-digit",
                              day: "2-digit",
                              month: "2-digit",
                            })}
                          </td>
                          <td className="mono">
                            {r.symbol} {r.buy_exchange}→{r.sell_exchange}
                            {r.armable ? " · arm" : ""}
                          </td>
                          <td className="mono">{r.aes_score ?? "—"}</td>
                          <td className="mono">
                            {r.all_in_net_pct != null
                              ? `${Number(r.all_in_net_pct).toFixed(2)}%`
                              : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">Кликать первым (история)</div>
                <p className="analysis-hint">
                  Не гарантия $ — executable % и длительность по trust-stats.
                  На доске бейдж «первым» = top-3 среди «к исполнению».
                </p>
                {!trustStats || trustStats.assets.length === 0 ? (
                  <p className="analysis-hint">Ждём trust-stats…</p>
                ) : (
                  <table className="analysis-table">
                    <thead>
                      <tr>
                        <th>Монета</th>
                        <th>N</th>
                        <th>Exec</th>
                        <th>Мед. жизнь</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...trustStats.assets]
                        .filter((a) => a.episode_count >= 5)
                        .sort((a, b) => b.executable_pct - a.executable_pct)
                        .slice(0, 12)
                        .map((a) => (
                          <tr key={a.asset}>
                            <td className="mono">{a.asset}</td>
                            <td className="mono">{a.episode_count}</td>
                            <td className="mono">
                              {a.executable_pct.toFixed(0)}%
                            </td>
                            <td className="mono">
                              {a.avg_duration_ms >= 60_000
                                ? `${(a.avg_duration_ms / 60_000).toFixed(1)}м`
                                : `${Math.round(a.avg_duration_ms / 1000)}с`}
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">Топ монет</div>
                {summary.top_assets.length === 0 ? (
                  <p className="analysis-hint">Пока нет закрытых эпизодов.</p>
                ) : (
                  <table className="analysis-table">
                    <thead>
                      <tr>
                        <th>Монета</th>
                        <th>N</th>
                        <th>Пик</th>
                        <th>Exec</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.top_assets.map((a) => (
                        <tr key={a.asset}>
                          <td className="mono">{a.asset}</td>
                          <td className="mono">{a.count}</td>
                          <td className="mono">{formatNetPct(a.avg_peak)}</td>
                          <td className="mono">
                            {a.executable_pct.toFixed(0)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">Пары бирж</div>
                {summary.top_pairs.length === 0 ? (
                  <p className="analysis-hint">Нет данных.</p>
                ) : (
                  <table className="analysis-table">
                    <thead>
                      <tr>
                        <th>Маршрут</th>
                        <th>N</th>
                        <th>Пик</th>
                        <th>Exec</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.top_pairs.map((p) => (
                        <tr key={`${p.buy_exchange}-${p.sell_exchange}`}>
                          <td className="mono">
                            {EXCHANGE_RU[p.buy_exchange as ExchangeId] ??
                              p.buy_exchange}
                            →
                            {EXCHANGE_RU[p.sell_exchange as ExchangeId] ??
                              p.sell_exchange}
                          </td>
                          <td className="mono">{p.count}</td>
                          <td className="mono">{formatNetPct(p.avg_peak)}</td>
                          <td className="mono">
                            {p.executable_pct.toFixed(0)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">
                  Глубина (средний net @ объём)
                </div>
                {summary.depth.length === 0 ? (
                  <p className="analysis-hint">
                    Сэмплы стакана появятся на длинных эпизодах (~30с).
                  </p>
                ) : (
                  <table className="analysis-table">
                    <thead>
                      <tr>
                        <th>Объём</th>
                        <th>Net</th>
                        <th>Thin</th>
                        <th>N</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.depth.map((d) => (
                        <tr key={d.notional_usdt}>
                          <td className="mono">
                            ${d.notional_usdt.toLocaleString("en-US")}
                          </td>
                          <td className="mono">
                            {d.avg_net_pct != null
                              ? formatNetPct(d.avg_net_pct)
                              : "—"}
                          </td>
                          <td className="mono">{d.thin_pct.toFixed(0)}%</td>
                          <td className="mono">{d.samples}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">
                  Круги{" "}
                  <span className="muted">
                    ({visibleRounds.length}
                    {roundsTotal > visibleRounds.length
                      ? ` / ${roundsTotal}`
                      : ""}
                    )
                  </span>
                </div>
                <p className="analysis-hint">
                  Win-rate / fact net — только боевые (live). Учебные paper в
                  PnL не входят.
                </p>
                <section className="analysis-stats" style={{ marginBottom: 12 }}>
                  <div className="stat">
                    <div className="stat-k">В выборке</div>
                    <div className="stat-v mono">{roundStats.count}</div>
                  </div>
                  <div className="stat">
                    <div className="stat-k">Учебные</div>
                    <div className="stat-v mono">{roundStats.paper}</div>
                  </div>
                  <div className="stat">
                    <div className="stat-k">Win-rate live</div>
                    <div className="stat-v mono">
                      {roundStats.winRate != null
                        ? `${roundStats.winRate.toFixed(0)}%`
                        : "—"}
                    </div>
                  </div>
                  <div className="stat">
                    <div className="stat-k">Ср. fact net</div>
                    <div className="stat-v mono">
                      {roundStats.avgNet != null
                        ? formatNetPct(roundStats.avgNet)
                        : "—"}
                    </div>
                  </div>
                  <div className="stat">
                    <div className="stat-k">Мед. путь</div>
                    <div className="stat-v mono">
                      {fmtDur(roundStats.medianTransit)}
                    </div>
                  </div>
                </section>
                <div className="analysis-ep-list">
                  {visibleRounds.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className={`ep-row${selectedRound?.id === r.id ? " is-on" : ""}`}
                      onClick={() => setSelectedRound(r)}
                    >
                      <span className="mono ep-asset">{r.asset}</span>
                      <span className="ep-route muted">
                        {EXCHANGE_RU[r.buy_exchange]}→
                        {EXCHANGE_RU[r.sell_exchange]}
                      </span>
                      <span className="mono">
                        {isPaperRound(r)
                          ? "учебн."
                          : r.pnl_usdt != null
                            ? `${r.pnl_usdt >= 0 ? "+" : ""}${r.pnl_usdt.toFixed(2)}$`
                            : "—"}
                      </span>
                      <span className="mono">{fmtDur(r.transit_ms)}</span>
                      <span
                        className={`ep-flag${r.status === "completed" ? " ok" : " bad"}`}
                      >
                        {isPaperRound(r)
                          ? "учебный"
                          : (ROUND_TRIP_STATUS_RU[r.status] ?? r.status)}
                      </span>
                      <span
                        className="muted mono"
                        style={{ fontSize: "0.75rem" }}
                      >
                        {r.episode_id ? "ep✓" : "ep—"}
                        {r.operator_tag
                          ? ` · ${TAG_RU[r.operator_tag]}`
                          : ""}{" "}
                        · {fmtWhen(r.started_at)}
                      </span>
                    </button>
                  ))}
                  {!visibleRounds.length ? (
                    <p className="analysis-hint">
                      Кругов за период нет — guided или матчер по ногам с бирж.
                    </p>
                  ) : null}
                </div>

                {selectedRound ? (
                  <div className="ep-detail">
                    <div className="analysis-card-title">
                      {selectedRound.asset}{" "}
                      <span className="muted mono">
                        {ROUND_TRIP_STATUS_RU[selectedRound.status]}
                      </span>
                    </div>
                    <dl className="ep-dl">
                      <div>
                        <dt>Маршрут</dt>
                        <dd className="mono">
                          {EXCHANGE_RU[selectedRound.buy_exchange]} →{" "}
                          {EXCHANGE_RU[selectedRound.sell_exchange]}
                          {selectedRound.network
                            ? ` · ${selectedRound.network}`
                            : ""}
                        </dd>
                      </div>
                      {selectedRound.status === "completed" ? (
                        <div>
                          <dt>USDT</dt>
                          <dd>
                            {EXCHANGE_RU[selectedRound.sell_exchange] ??
                              selectedRound.sell_exchange}
                          </dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>P&amp;L</dt>
                        <dd className="mono">
                          {selectedRound.pnl_usdt != null
                            ? `${selectedRound.pnl_usdt >= 0 ? "+" : ""}${selectedRound.pnl_usdt.toFixed(2)}$`
                            : "—"}
                          {selectedRound.fact_net_pct != null
                            ? ` · ${formatNetPct(selectedRound.fact_net_pct)}`
                            : ""}
                          {selectedRound.fees_usdt != null
                            ? ` · fees ${selectedRound.fees_usdt.toFixed(2)}$`
                            : ""}
                        </dd>
                      </div>
                      <div>
                        <dt>Ноги</dt>
                        <dd className="mono">
                          buy×{selectedRound.buy_fill_ids.length} · sell×
                          {selectedRound.sell_fill_ids.length}
                          {selectedRound.withdraw_id ? " · wd✓" : " · wd—"}
                          {selectedRound.deposit_id ? " · dep✓" : " · dep—"}
                        </dd>
                      </div>
                      <div>
                        <dt>Confidence</dt>
                        <dd>
                          {MATCH_CONFIDENCE_RU[
                            selectedRound.confidence as MatchConfidence
                          ] ?? selectedRound.confidence}
                        </dd>
                      </div>
                      <div>
                        <dt>Эпизод</dt>
                        <dd className="mono">
                          {selectedRound.episode_id ?? "—"}
                        </dd>
                      </div>
                      <div>
                        <dt>Время</dt>
                        <dd className="mono">
                          {fmtWhen(selectedRound.started_at)}
                          {selectedRound.completed_at
                            ? ` → ${fmtWhen(selectedRound.completed_at)}`
                            : ""}{" "}
                          ({fmtDur(selectedRound.transit_ms)})
                        </dd>
                      </div>
                    </dl>
                    <div className="analysis-cfg-row" style={{ marginTop: 8 }}>
                      <span className="analysis-hint" style={{ margin: 0 }}>
                        Тег:
                      </span>
                      {TAG_OPTIONS.map((t) => (
                        <button
                          key={t.label}
                          type="button"
                          className={`link-btn${
                            selectedRound.operator_tag === t.value
                              ? " is-on"
                              : ""
                          }`}
                          disabled={tagging}
                          onClick={() => void onTagRound(t.value)}
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </section>

              <section className="analysis-card">
                <div className="analysis-card-title">
                  Эпизоды <span className="muted">({total})</span>
                </div>
                <div className="analysis-ep-list">
                  {episodes.map((ep) => (
                    <button
                      key={ep.id}
                      type="button"
                      className={`ep-row${selected?.id === ep.id ? " is-on" : ""}`}
                      onClick={() => setSelected(ep)}
                    >
                      <span className="mono ep-asset">{ep.asset}</span>
                      <span className="ep-route muted">
                        {EXCHANGE_RU[ep.buy_exchange]}→
                        {EXCHANGE_RU[ep.sell_exchange]}
                      </span>
                      <span className="mono">
                        пик {formatNetPct(ep.peak_net_pct)}
                      </span>
                      <span className="mono">{fmtDur(ep.duration_ms)}</span>
                      <span
                        className={`ep-flag${ep.executable ? " ok" : " bad"}`}
                      >
                        {ep.executable ? "exec" : "block"}
                      </span>
                    </button>
                  ))}
                  {!episodes.length ? (
                    <p className="analysis-hint">
                      Закрытых эпизодов за период нет — подождите, пока спреды
                      поживут над порогом сбора.
                    </p>
                  ) : null}
                </div>

                {selected ? (
                  <div className="ep-detail">
                    <div className="analysis-card-title">
                      {selected.asset}{" "}
                      <span className="muted mono">{selected.symbol}</span>
                    </div>
                    <dl className="ep-dl">
                      <div>
                        <dt>Маршрут</dt>
                        <dd className="mono">
                          {EXCHANGE_RU[selected.buy_exchange]} →{" "}
                          {EXCHANGE_RU[selected.sell_exchange]}
                          {selected.network_label
                            ? ` · ${selected.network_label}`
                            : ""}
                        </dd>
                      </div>
                      <div>
                        <dt>Время</dt>
                        <dd className="mono">
                          {fmtWhen(selected.started_at)} →{" "}
                          {selected.ended_at
                            ? fmtWhen(selected.ended_at)
                            : "…"}{" "}
                          ({fmtDur(selected.duration_ms)})
                        </dd>
                      </div>
                      <div>
                        <dt>Net</dt>
                        <dd className="mono">
                          пик {formatNetPct(selected.peak_net_pct)}
                          {selected.median_net_pct != null
                            ? ` · мед ${formatNetPct(selected.median_net_pct)}`
                            : ""}
                          {selected.final_net_pct != null
                            ? ` · финал ${formatNetPct(selected.final_net_pct)}`
                            : ""}
                        </dd>
                      </div>
                      <div>
                        <dt>Статус</dt>
                        <dd>
                          {selected.executable ? "executable" : "не executable"}
                          {selected.fee_known ? " · fee известна" : " · fee ?"}
                          {" · "}
                          {reasonRu(selected.end_reason)}
                        </dd>
                      </div>
                      {selected.depth.length ? (
                        <div>
                          <dt>Depth</dt>
                          <dd className="mono">
                            {selected.depth
                              .map(
                                (d) =>
                                  `$${d.notional_usdt}:${formatNetPct(d.net_pct)}${d.thin ? " thin" : ""}`,
                              )
                              .join(" · ")}
                          </dd>
                        </div>
                      ) : null}
                      {(() => {
                        const thin =
                          selected.depth.some((d) => d.thin) ||
                          !selected.executable;
                        const trust = scoreSignalTrust({
                          markers: selected.executable
                            ? thin
                              ? ["THIN"]
                              : ["CLEAR"]
                            : ["BLOCK"],
                          thin,
                          stale: false,
                          net_pct: selected.peak_net_pct,
                          age_band:
                            selected.duration_ms < 90_000
                              ? "fresh"
                              : selected.duration_ms < 12 * 60_000
                                ? "normal"
                                : "late",
                          asset: selected.asset,
                          buy_exchange: selected.buy_exchange,
                          sell_exchange: selected.sell_exchange,
                          stats: trustStats,
                        });
                        return (
                          <div>
                            <dt>Доверие</dt>
                            <dd>
                              <span
                                className={`trust-pill trust-${trust.band}`}
                              >
                                {TRUST_BAND_RU[trust.band]} · {trust.score}
                              </span>
                              <span className="muted">
                                {" "}
                                — {TRUST_BAND_HINT_RU[trust.band]}
                              </span>
                              <ul className="trust-reasons">
                                {trust.reasons.map((r) => (
                                  <li
                                    key={`${r.code}-${r.text}`}
                                    className="mono"
                                  >
                                    <span
                                      className={
                                        r.delta >= 0
                                          ? "trust-plus"
                                          : "trust-minus"
                                      }
                                    >
                                      {r.delta >= 0
                                        ? `+${r.delta}`
                                        : r.delta}
                                    </span>{" "}
                                    {r.text}
                                  </li>
                                ))}
                              </ul>
                            </dd>
                          </div>
                        );
                      })()}
                    </dl>
                  </div>
                ) : null}
              </section>
            </>
          ) : null}
        </div>
      </aside>
    </div>,
    document.body,
  );
}

/** Sticky trigger rendered when drawer closed — separate for layout. */
export function AnalysisFab({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="analysis-fab"
      onClick={onClick}
      title="Анализ сигналов"
    >
      Анализ
    </button>
  );
}
