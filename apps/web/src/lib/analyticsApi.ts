import type {
  AnalyticsConfig,
  AnalyticsRunMeta,
  RoundTrip,
  SignalEpisode,
  TrustStatsBundle,
} from "@cad/shared";

import { gatewayHttp } from "./apiBase";

const API = () => gatewayHttp();

function headers(accessToken?: string | null): HeadersInit {
  const h: HeadersInit = { "content-type": "application/json" };
  if (accessToken) h.Authorization = `Bearer ${accessToken}`;
  return h;
}

export type AnalyticsFilters = {
  from?: number;
  to?: number;
  min_net?: number;
  buy?: string;
  sell?: string;
  executable_only?: boolean;
  /** Default clean. Pass all to include quarantine. */
  quality?: "clean" | "quarantine" | "all";
  limit?: number;
  offset?: number;
};

export type AnalyticsSummary = {
  episode_count: number;
  executable_count: number;
  executable_pct: number;
  avg_duration_ms: number;
  median_duration_ms: number | null;
  avg_peak_net_pct: number | null;
  duration_buckets: { key: string; label: string; count: number }[];
  top_assets: {
    asset: string;
    count: number;
    avg_peak: number;
    executable_pct: number;
  }[];
  top_pairs: {
    buy_exchange: string;
    sell_exchange: string;
    count: number;
    avg_peak: number;
    executable_pct: number;
  }[];
  depth: {
    notional_usdt: number;
    samples: number;
    avg_net_pct: number | null;
    thin_pct: number;
  }[];
  end_reasons: { reason: string; count: number }[];
};

function qs(f: AnalyticsFilters): string {
  const p = new URLSearchParams();
  if (f.from != null) p.set("from", String(f.from));
  if (f.to != null) p.set("to", String(f.to));
  if (f.min_net != null) p.set("min_net", String(f.min_net));
  if (f.buy) p.set("buy", f.buy);
  if (f.sell) p.set("sell", f.sell);
  if (f.executable_only) p.set("executable_only", "1");
  if (f.quality) p.set("quality", f.quality);
  if (f.limit != null) p.set("limit", String(f.limit));
  if (f.offset != null) p.set("offset", String(f.offset));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export async function fetchAnalyticsConfig(accessToken?: string | null) {
  const res = await fetch(`${API()}/api/analytics/config`, {
    credentials: "include",
    headers: headers(accessToken),
  });
  if (!res.ok) throw new Error("config_failed");
  return (await res.json()) as AnalyticsConfig & {
    open_episodes: number;
    run: AnalyticsRunMeta | null;
  };
}

export async function saveAnalyticsConfig(
  body: { min_net_pct: number; notional_usdt: number },
  accessToken?: string | null,
) {
  const res = await fetch(`${API()}/api/analytics/config`, {
    method: "PUT",
    credentials: "include",
    headers: headers(accessToken),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error("config_save_failed");
  return (await res.json()) as AnalyticsConfig & {
    open_episodes: number;
    run: AnalyticsRunMeta | null;
  };
}

export async function fetchAnalyticsSummary(
  filters: AnalyticsFilters,
  accessToken?: string | null,
) {
  const res = await fetch(`${API()}/api/analytics/summary${qs(filters)}`, {
    credentials: "include",
    headers: headers(accessToken),
  });
  if (!res.ok) throw new Error("summary_failed");
  return (await res.json()) as {
    summary: AnalyticsSummary;
    live: {
      open_episodes: number;
      config: AnalyticsConfig;
      run: AnalyticsRunMeta | null;
    };
  };
}

export async function fetchAnalyticsEpisodes(
  filters: AnalyticsFilters,
  accessToken?: string | null,
) {
  const res = await fetch(`${API()}/api/analytics/episodes${qs(filters)}`, {
    credentials: "include",
    headers: headers(accessToken),
  });
  if (!res.ok) throw new Error("episodes_failed");
  return (await res.json()) as {
    episodes: SignalEpisode[];
    total: number;
  };
}

export async function fetchOutcomeRounds(
  filters: { from?: number; to?: number; limit?: number },
  accessToken?: string | null,
) {
  const res = await fetch(
    `${API()}/api/outcomes/rounds${qs({
      from: filters.from,
      to: filters.to,
      limit: filters.limit ?? 30,
    })}`,
    {
      credentials: "include",
      headers: headers(accessToken),
    },
  );
  if (!res.ok) throw new Error("rounds_failed");
  return (await res.json()) as { rounds: RoundTrip[]; total: number };
}

export async function patchOutcomeRoundTag(
  id: string,
  operator_tag: "not_ours" | "partial" | "reject_match" | null,
  accessToken?: string | null,
) {
  const res = await fetch(`${API()}/api/outcomes/rounds/${id}`, {
    method: "PATCH",
    credentials: "include",
    headers: headers(accessToken),
    body: JSON.stringify({ operator_tag }),
  });
  if (!res.ok) throw new Error("tag_failed");
  return (await res.json()) as {
    ok: true;
    id: string;
    operator_tag: string | null;
  };
}

export async function fetchTrustStats(accessToken?: string | null) {
  const res = await fetch(`${API()}/api/analytics/trust-stats`, {
    credentials: "include",
    headers: headers(accessToken),
  });
  if (!res.ok) throw new Error("trust_stats_failed");
  return (await res.json()) as { stats: TrustStatsBundle };
}

export type HealthOnlineSummary = {
  window_ms: number;
  exchanges: Array<{
    exchange: string;
    online_pct: number;
    samples: number;
    incidents: number;
  }>;
  feed_incidents: number;
};

export async function fetchHealthOnline(
  accessToken?: string | null,
  windowH = 24,
) {
  const res = await fetch(
    `${API()}/api/analytics/health-online?window_h=${windowH}`,
    {
      credentials: "include",
      headers: headers(accessToken),
    },
  );
  if (!res.ok) throw new Error("health_online_failed");
  return (await res.json()) as HealthOnlineSummary;
}
