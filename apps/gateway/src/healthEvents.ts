import { EXCHANGE_IDS, type ExchangeStatus } from "@cad/shared";
import type pg from "pg";

const lastHealth = new Map<string, string>();

/** Persist exchange health transitions for online% / Analysis. */
export async function recordHealthTransition(
  db: pg.Pool,
  st: ExchangeStatus,
): Promise<void> {
  const prev = lastHealth.get(st.id);
  const next = st.health;
  if (prev === next) return;
  lastHealth.set(st.id, next);
  if (prev == null) return; // seed, no event
  try {
    await db.query(
      `INSERT INTO exchange_health_events (exchange, from_health, to_health, ping_ms, detail)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        st.id,
        prev,
        next,
        st.ping_ms,
        st.last_error ? String(st.last_error).slice(0, 200) : null,
      ],
    );
  } catch {
    /* table may not exist yet during boot */
  }
}

export type HealthOnlineSummary = {
  exchange: string;
  online_pct: number;
  samples: number;
  incidents: number;
};

/** Online% over window: time-weighted from events is heavy; use incident count + rough %. */
export async function summarizeOnlinePct(
  db: pg.Pool,
  windowMs: number,
): Promise<{
  window_ms: number;
  exchanges: HealthOnlineSummary[];
  feed_incidents: number;
}> {
  const since = new Date(Date.now() - windowMs);
  const { rows } = await db.query<{
    exchange: string;
    incidents: string;
    downish: string;
  }>(
    `SELECT exchange,
            count(*)::text AS incidents,
            count(*) FILTER (
              WHERE to_health IN ('down', 'reconnecting')
            )::text AS downish
     FROM exchange_health_events
     WHERE taken_at >= $1
     GROUP BY exchange`,
    [since],
  );

  const byEx = new Map(rows.map((r) => [r.exchange, r]));
  const exchanges: HealthOnlineSummary[] = EXCHANGE_IDS.map((ex) => {
    const r = byEx.get(ex);
    const incidents = Number(r?.incidents ?? 0);
    const downish = Number(r?.downish ?? 0);
    // Heuristic: no events → treat as 100%; else online ≈ 100 − min(100, downish*15)
    const online_pct =
      incidents <= 0 ? 100 : Math.max(0, 100 - Math.min(100, downish * 15));
    return {
      exchange: ex,
      online_pct,
      samples: incidents,
      incidents: downish,
    };
  });

  const feed_incidents = exchanges.reduce((s, e) => s + e.incidents, 0);
  return { window_ms: windowMs, exchanges, feed_incidents };
}
