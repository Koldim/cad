import { gatewayHttp } from "./apiBase";

export type AutopilotMode = "off" | "advise" | "armed" | "halt";
export type AutopilotPolicy = "learning" | "strict";

export type AutopilotCandidate = {
  spread_id: string;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  network: string | null;
  amount_usdt: number;
  all_in_net_pct: number;
  all_in_net_usdt: number;
  aes_score: number;
  armable: boolean;
  reasons: string[];
  inventory_sink_score: number;
  survival_gap_ms: number | null;
  book?: "careful" | "risky" | null;
  regime?: string | null;
};

export type AutopilotExchangeHealth = {
  id: string;
  health: "online" | "degraded" | "down" | "reconnecting";
  ping_ms: number | null;
  last_tick_at: number | null;
  last_error: string | null;
};

export type AutopilotStatus = {
  mode: AutopilotMode;
  policy?: AutopilotPolicy;
  idle_timeout_min: number;
  idle_timeout_options: number[];
  /** When Авто was turned on (session start). */
  armed_at?: number | null;
  /** When session idle will flip Авто → Советы. */
  idle_deadline_at?: number | null;
  aes_min_score: number;
  min_net_pct: number;
  max_concurrent?: number;
  champion_enabled?: boolean;
  size_stage?: string;
  careful_floor_net_pct?: number;
  risky_floor_net_pct?: number;
  regime?: {
    regime: string;
    min_net: number;
    sticky_s: number;
    mid_ema: number | null;
    probe_n: number;
    updated_at: number;
  } | null;
  champion?: {
    enabled: boolean;
    stage: string;
    careful_need: number;
    risky_need: number | null;
  } | null;
  /** Parser feed health — same Redis source as Board venue dots. */
  exchanges?: AutopilotExchangeHealth[];
  runtime: {
    mode: AutopilotMode;
    last_tick_at: number | null;
    armed_at?: number | null;
    armable_n: number;
    candidates: AutopilotCandidate[];
    error: string | null;
    halt_reason?: string | null;
  };
  halt?: { reason: string; at: number } | null;
  note?: string;
  /** MIDAS 2.0 cutover / Legs flags (FAB rubrik when cutover). */
  midas2?: {
    cutover: boolean;
    live: boolean;
    spot_execute: boolean;
    legs_ioc: boolean;
    shadow: boolean;
    halt: boolean;
  };
};

function authHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

export type AutopilotPreflightCheck = {
  id: string;
  ok: boolean;
  severity: "block" | "warn";
  title: string;
  detail: string;
  fix?: string;
};

export type AutopilotPreflight = {
  ok: boolean;
  blocked: boolean;
  checked_at: number;
  checks: AutopilotPreflightCheck[];
};

export async function fetchAutopilotStatus(
  accessToken: string,
): Promise<AutopilotStatus> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/status`, {
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) throw new Error(`autopilot status ${res.status}`);
  return res.json() as Promise<AutopilotStatus>;
}

export async function fetchAutopilotPreflight(
  accessToken: string,
): Promise<AutopilotPreflight> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/preflight`, {
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) throw new Error(`autopilot preflight ${res.status}`);
  return res.json() as Promise<AutopilotPreflight>;
}

export async function setAutopilotMode(
  accessToken: string,
  body: {
    mode?: AutopilotMode;
    idle_timeout_min?: number;
    policy?: AutopilotPolicy;
    max_concurrent?: number;
    aes_min_score?: number;
    min_net_pct?: number;
    force?: boolean;
  },
): Promise<{
  ok: boolean;
  mode: AutopilotMode;
  policy?: AutopilotPolicy;
  idle_timeout_min: number;
  max_concurrent?: number;
  aes_min_score?: number;
  min_net_pct?: number;
}> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/mode`, {
    method: "PUT",
    headers: authHeaders(accessToken),
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 400) || `mode ${res.status}`);
  }
  return res.json() as Promise<{
    ok: boolean;
    mode: AutopilotMode;
    policy?: AutopilotPolicy;
    idle_timeout_min: number;
  }>;
}

/** Manual lever: sell idle alts → USDT. */
export async function liquidateAutopilotAlts(
  accessToken: string,
  minUsdt = 0.5,
): Promise<{
  ok: boolean;
  sold_n: number;
  usdt_approx: number;
  message: string;
  results?: Array<{
    exchange: string;
    asset: string;
    sold: boolean;
    qty: number;
    usdtApprox: number;
    reason?: string;
  }>;
}> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/liquidate-alts`, {
    method: "POST",
    headers: authHeaders(accessToken),
    credentials: "include",
    body: JSON.stringify({ min_usdt: minUsdt }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 400) || `liquidate ${res.status}`);
  }
  return res.json() as Promise<{
    ok: boolean;
    sold_n: number;
    usdt_approx: number;
    message: string;
  }>;
}

/** Clear burn/circuit Halt → advise (resets burn window). */
export async function clearAutopilotHalt(accessToken: string): Promise<{
  ok: boolean;
  mode: AutopilotMode;
  cleared: boolean;
  previous_reason: string | null;
}> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/clear-halt`, {
    method: "POST",
    headers: authHeaders(accessToken),
    credentials: "include",
    body: "{}",
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 400) || `clear-halt ${res.status}`);
  }
  return res.json() as Promise<{
    ok: boolean;
    mode: AutopilotMode;
    cleared: boolean;
    previous_reason: string | null;
  }>;
}

export async function sendAutopilotHeartbeat(
  accessToken: string,
): Promise<void> {
  // Fastify rejects empty body when Content-Type is application/json (400).
  await fetch(`${gatewayHttp()}/api/autopilot/heartbeat`, {
    method: "POST",
    headers: authHeaders(accessToken),
    credentials: "include",
    body: "{}",
  });
}

export async function fetchAutopilotShadow(
  accessToken: string,
  limit = 30,
): Promise<{
  items: Array<{
    id: string;
    created_at: string;
    kind: string;
    mode: string;
    symbol: string;
    buy_exchange: string;
    sell_exchange: string;
    network: string | null;
    all_in_net_pct: number | null;
    aes_score: number | null;
    armable: boolean;
    reasons_json: string[];
  }>;
}> {
  const res = await fetch(
    `${gatewayHttp()}/api/autopilot/shadow?limit=${limit}`,
    {
      headers: authHeaders(accessToken),
      credentials: "include",
    },
  );
  if (!res.ok) throw new Error(`shadow ${res.status}`);
  return res.json() as Promise<{
    items: Array<{
      id: string;
      created_at: string;
      kind: string;
      mode: string;
      symbol: string;
      buy_exchange: string;
      sell_exchange: string;
      network: string | null;
      all_in_net_pct: number | null;
      aes_score: number | null;
      armable: boolean;
      reasons_json: string[];
    }>;
  }>;
}

export async function fetchAutopilotMetrics(accessToken: string): Promise<{
  transfer_by_network: Array<{
    network: string;
    n: number;
    p50_ms: number | null;
    p90_ms: number | null;
  }>;
}> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/metrics`, {
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) throw new Error(`metrics ${res.status}`);
  return res.json() as Promise<{
    transfer_by_network: Array<{
      network: string;
      n: number;
      p50_ms: number | null;
      p90_ms: number | null;
    }>;
  }>;
}

export type CadProcess = {
  id: string;
  kind: "veto_pending" | "guided_round" | "aborting" | "halted_notice";
  trade_id: string | null;
  spread_id: string | null;
  symbol: string;
  buy_exchange: string;
  sell_exchange: string;
  network: string | null;
  amount_usdt: number;
  aes_score: number | null;
  reasons: string[];
  state: string;
  created_at: number;
  updated_at: number;
  veto_deadline_at: number | null;
  source: "autopilot" | "manual";
  user_id: string;
  panel: {
    phase: string | null;
    pnl_running: number | null;
    blockers: string[];
    last_event: string | null;
  };
};

export async function fetchAutopilotProcesses(
  accessToken: string,
): Promise<{ items: CadProcess[] }> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/processes`, {
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) throw new Error(`processes ${res.status}`);
  return res.json() as Promise<{ items: CadProcess[] }>;
}

export async function cancelAutopilotVeto(
  accessToken: string,
  id: string,
): Promise<void> {
  const res = await fetch(
    `${gatewayHttp()}/api/autopilot/processes/${id}/veto`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      credentials: "include",
    },
  );
  if (!res.ok) throw new Error(`veto cancel ${res.status}`);
}

export async function dismissAutopilotProcess(
  accessToken: string,
  id: string,
): Promise<void> {
  const res = await fetch(
    `${gatewayHttp()}/api/autopilot/processes/${id}/dismiss`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      credentials: "include",
    },
  );
  if (!res.ok) throw new Error(`dismiss ${res.status}`);
}

export async function startAutopilotVetoNow(
  accessToken: string,
  id: string,
): Promise<{ ok: boolean; trade_id?: string }> {
  const res = await fetch(
    `${gatewayHttp()}/api/autopilot/processes/${id}/start-now`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      credentials: "include",
    },
  );
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 200) || `start-now ${res.status}`);
  }
  return res.json() as Promise<{ ok: boolean; trade_id?: string }>;
}

export type SessionSummary = {
  mode: AutopilotMode;
  policy?: AutopilotPolicy;
  armed_at: number | null;
  armable_n: number;
  last_event: string;
  completes_positive_7d?: number;
  completes_session?: number;
  pnl_24h?: number | null;
  earn_ready?: boolean;
  skip_by_reason: Partial<Record<string, number>>;
  skip_top: string;
  skip_n?: number;
  skew_pct?: number | null;
};

export async function fetchAutopilotSessionSummary(
  accessToken: string,
): Promise<SessionSummary> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/session-summary`, {
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) throw new Error(`session-summary ${res.status}`);
  return res.json() as Promise<SessionSummary>;
}

export type WhitelistPendingItem = {
  id: string;
  add_on: string;
  dest?: string;
  asset: string;
  network: string;
  address: string;
  tag?: string | null;
};

export async function fetchWhitelistPending(
  accessToken: string,
): Promise<{ items: WhitelistPendingItem[] }> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/whitelist-pending`, {
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) throw new Error(`whitelist-pending ${res.status}`);
  return res.json() as Promise<{ items: WhitelistPendingItem[] }>;
}

/** Pull live USDT deposit addresses into pending whitelist (no withdraw). */
export async function refreshWhitelistPending(
  accessToken: string,
): Promise<{
  items: WhitelistPendingItem[];
  seeded?: number;
  failed?: Array<{ dest: string; network: string; error: string }>;
}> {
  const res = await fetch(
    `${gatewayHttp()}/api/autopilot/whitelist-pending/refresh`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      credentials: "include",
      body: "{}",
    },
  );
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(t.slice(0, 300) || `whitelist-refresh ${res.status}`);
  }
  return res.json() as Promise<{
    items: WhitelistPendingItem[];
    seeded?: number;
    failed?: Array<{ dest: string; network: string; error: string }>;
  }>;
}

export async function markWhitelistAdded(
  accessToken: string,
  id: string,
): Promise<void> {
  const res = await fetch(
    `${gatewayHttp()}/api/autopilot/whitelist-pending/${id}/added`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      credentials: "include",
      body: "{}",
    },
  );
  if (!res.ok) throw new Error(`whitelist added ${res.status}`);
}

/** Mark many pending rows after a batch CEX whitelist session. */
export async function markWhitelistAddedBatch(
  accessToken: string,
  ids: string[],
): Promise<{ ok: string[]; failed: string[] }> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      await markWhitelistAdded(accessToken, id);
      ok.push(id);
    } catch {
      failed.push(id);
    }
  }
  return { ok, failed };
}

export type EqualizeLegView = {
  from: string;
  to: string;
  amount_usdt: number;
  network: string;
  fee_usdt: number | null;
  status: "planned" | "sent" | "credited" | "failed" | "shadow";
  withdraw_id?: string;
  dest_address?: string | null;
  dest_tag?: string | null;
  address_ok?: boolean;
  proven?: boolean;
  block_reason?: string | null;
};

export type EqualizePlanView = {
  total_free_usdt: number;
  targets: Record<string, number>;
  free: Record<string, number>;
  legs: EqualizeLegView[];
  est_fee_usdt: number;
  skipped_reason?: string;
  shadow?: boolean;
  started_at?: number;
};

export type EqualizeProgressView = {
  total: number;
  done: number;
  failed: number;
  waiting: number;
  fee_spent_usdt: number;
  fee_est_usdt: number;
};

export type EqualizeResult = {
  ok: boolean;
  mode?: "shadow" | "live";
  plan?: EqualizePlanView | null;
  progress?: EqualizeProgressView;
  message?: string;
  error?: string;
};

export async function postAutopilotEqualize(
  accessToken: string,
  execute = false,
): Promise<EqualizeResult> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/equalize`, {
    method: "POST",
    headers: authHeaders(accessToken),
    credentials: "include",
    body: JSON.stringify({ execute }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 300) || `equalize ${res.status}`);
  }
  return res.json() as Promise<EqualizeResult>;
}

export async function fetchAutopilotEqualize(
  accessToken: string,
): Promise<EqualizeResult> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/equalize`, {
    method: "GET",
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 300) || `equalize status ${res.status}`);
  }
  return res.json() as Promise<EqualizeResult>;
}

/** MIDAS 2.0 float / CORE4 tile payload (read-only). */
export type Midas2AssetUi = {
  asset: string;
  usdt: number;
  target_usdt: number;
  fill_pct: number;
  ok: boolean;
};

export type Midas2VenueUi = {
  venue: string;
  role: "core4";
  health_hint: "ok" | "gap" | "empty";
  cash_usdt: number;
  cash_target_usdt: number;
  cash_delta_usdt: number;
  cash_ok: boolean;
  inv_usdt: number;
  inv_target_usdt: number;
  inv_pct: number;
  equity_usdt: number;
  equity_delta_24h_usdt?: number | null;
  equity_delta_24h_pct?: number | null;
  spark?: number[];
  assets?: Midas2AssetUi[];
  cells_ok: number;
  cells_total: number;
  ready: boolean;
  /** W3: ws | rest | rest_safety */
  balance_source?: string | null;
};

export type Midas2FloatStatus = {
  bank_usdt: number;
  inv_frac: number;
  cell_target_usdt: number;
  cash_target_usdt: number;
  assets: string[];
  venues: string[];
  venues_ui: Midas2VenueUi[];
  satellite_usdt: Record<string, number>;
  satellites_enabled?: boolean;
  summary: {
    cells_ok: number;
    cells_total: number;
    cash_ok: number;
    inv_actual_usdt: number;
    cash_actual_usdt: number;
    inv_pct_bank: number;
    satellite_total_usdt: number;
    ready: boolean;
  };
};

export async function fetchMidas2Float(
  accessToken: string,
): Promise<Midas2FloatStatus> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/midas2-float`, {
    method: "GET",
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 300) || `midas2-float ${res.status}`);
  }
  return res.json() as Promise<Midas2FloatStatus>;
}

export type Midas2FloatRiskStatus = {
  mode: "ok" | "soft" | "hard" | "trim" | "unknown";
  index: number | null;
  index_ret_pct: number | null;
  hwm_ret_pct: number | null;
  soft_halt_until: number | null;
  inv_frac_target: number;
  inv_frac_actual: number | null;
  assets_priced: number;
  assets_total: number;
  planned: string[];
  execute_enabled: boolean;
  last_tick_at: number | null;
  note: string;
};

export type Midas2KpiStatus = {
  arb: {
    would_pnl_usdt_day: number;
    would_take: number;
    regime: string | null;
    enabled: boolean;
  };
  equity: {
    usdt: number;
    cash_usdt: number;
    inv_usdt: number;
    inv_pct_bank: number;
    bank_usdt: number;
  };
  risk: {
    mode: string;
    index_ret_pct: number | null;
    hwm_ret_pct: number | null;
    soft_halt_until: number | null;
    execute_enabled?: boolean;
  };
  ship?: {
    pack: string;
    profile: string;
    one_leg: {
      dual_fill: number;
      one_leg: number;
      none: number;
      takes: number;
      one_leg_rate: number | null;
      profile: string;
      note: string;
    };
    rail_fuel: { needed: boolean; note: string };
    legs_live: boolean;
    smoke_max_usdt: number;
    size_max_usdt?: number;
    quote_cap_usdt?: number;
    size_unlocked?: boolean;
    size_note?: string;
    legs_day?: {
      ymd: string;
      dual_fill: number;
      one_leg: number;
      none: number;
      hedge_ok: number;
      hedge_fail: number;
      pnl_usdt: number;
    } | null;
    legs_ioc?: boolean;
    cutover?: boolean;
  };
  as_of: number;
};

export async function setMidas2Live(
  accessToken: string,
  live: boolean,
): Promise<{ ok: boolean; live: boolean }> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/midas2-live`, {
    method: "PUT",
    headers: authHeaders(accessToken),
    credentials: "include",
    body: JSON.stringify({ live }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 400) || `midas2-live ${res.status}`);
  }
  return res.json() as Promise<{ ok: boolean; live: boolean }>;
}

export async function fetchMidas2FloatRisk(
  accessToken: string,
): Promise<Midas2FloatRiskStatus> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/midas2-float-risk`, {
    method: "GET",
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 300) || `midas2-float-risk ${res.status}`);
  }
  return res.json() as Promise<Midas2FloatRiskStatus>;
}

export async function fetchMidas2Kpi(
  accessToken: string,
): Promise<Midas2KpiStatus> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/midas2-kpi`, {
    method: "GET",
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 300) || `midas2-kpi ${res.status}`);
  }
  return res.json() as Promise<Midas2KpiStatus>;
}

/** Legs board edge (CORE4 · live floor) — dock «Рынок» under cutover. */
export type Midas2BoardEdge = {
  id: string;
  symbol: string;
  asset: string;
  buy: string;
  sell: string;
  nr: number;
  book: "careful" | "wide";
  floor: number;
  live_need: number;
  traj_ok: boolean;
  live_ok: boolean;
  has_gate: boolean;
  fast_score: number;
  why: string | null;
};

export type Midas2EdgesStatus = {
  edges: Midas2BoardEdge[];
  regime: string;
  live_min_nr: number;
  live_buf: number;
  careful_floor: number;
  wide_floor: number;
  as_of: number;
};

export async function fetchMidas2Edges(
  accessToken: string,
): Promise<Midas2EdgesStatus> {
  const res = await fetch(`${gatewayHttp()}/api/autopilot/midas2-edges`, {
    method: "GET",
    headers: authHeaders(accessToken),
    credentials: "include",
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t.slice(0, 300) || `midas2-edges ${res.status}`);
  }
  return res.json() as Promise<Midas2EdgesStatus>;
}
