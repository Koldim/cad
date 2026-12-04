import type { ExecutedTrade, GuidedRoundState } from "@cad/shared";
import type pg from "pg";

function mapStatus(
  trade: ExecutedTrade,
): "completed" | "abandoned" | "partial" {
  if (trade.status === "completed") return "completed";
  if (
    trade.guided_state === "needs_attention" ||
    trade.guided_state === "failed_unwound"
  ) {
    return "partial";
  }
  return "abandoned";
}

async function findEpisodeId(
  db: pg.Pool,
  trade: ExecutedTrade,
): Promise<string | null> {
  const asset = trade.symbol.split("/")[0]?.toUpperCase() ?? "";
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM signal_episodes
     WHERE asset = $1
       AND buy_exchange = $2
       AND sell_exchange = $3
       AND started_at <= to_timestamp($4 / 1000.0)
       AND (ended_at IS NULL OR ended_at >= to_timestamp($4 / 1000.0))
     ORDER BY started_at DESC
     LIMIT 1`,
    [asset, trade.buy_exchange, trade.sell_exchange, trade.started_at],
  );
  return rows[0]?.id ?? null;
}

/** Upsert a round_trip row from a finished guided trade + optional episode join. */
export async function upsertRoundTripFromGuided(
  db: pg.Pool,
  trade: ExecutedTrade,
): Promise<void> {
  if (trade.kind !== "guided") return;
  const terminal: GuidedRoundState[] = [
    "completed",
    "aborted",
    "aborted_unwound",
    "failed",
    "failed_unwound",
    "needs_attention",
  ];
  if (
    trade.status === "in_progress" ||
    !trade.guided_state ||
    !terminal.includes(trade.guided_state)
  ) {
    return;
  }

  const asset = trade.symbol.split("/")[0]?.toUpperCase() ?? "UNKNOWN";
  const episodeId = await findEpisodeId(db, trade);
  const status = mapStatus(trade);
  const spent =
    (trade.buy_fill_price ?? 0) * (trade.buy_fill_qty ?? 0) +
    (trade.buy_fee_usdt ?? 0);
  const received =
    trade.legs?.sell != null
      ? (trade.legs.sell.price ?? 0) * (trade.legs.sell.qty ?? 0)
      : null;
  const fees =
    (trade.buy_fee_usdt ?? 0) +
    (trade.legs?.sell?.fee_usdt ?? 0) +
    (trade.legs?.unwind?.fee_usdt ?? 0);
  // Paper: do not write estimate into round_trips.pnl / fact_net.
  const pnl = trade.mode === "paper" ? null : trade.realized_pnl_usdt;
  const factNet =
    pnl != null && trade.notional_usdt > 0
      ? (pnl / trade.notional_usdt) * 100
      : null;
  const completedAt = trade.ended_at ?? Date.now();
  const transitMs = Math.max(0, completedAt - trade.started_at);

  await db.query(
    `INSERT INTO round_trips (
       status, confidence, asset, buy_exchange, sell_exchange, network,
       episode_id, usdt_spent, usdt_received, fees_usdt, pnl_usdt, fact_net_pct,
       started_at, completed_at, transit_ms, match_meta_json, guided_trade_id
     ) VALUES (
       $1, 'high', $2, $3, $4, $5,
       $6, $7, $8, $9, $10, $11,
       to_timestamp($12 / 1000.0), to_timestamp($13 / 1000.0), $14,
       $15::jsonb, $16
     )
     ON CONFLICT (guided_trade_id) DO UPDATE SET
       status = EXCLUDED.status,
       episode_id = COALESCE(EXCLUDED.episode_id, round_trips.episode_id),
       usdt_spent = EXCLUDED.usdt_spent,
       usdt_received = EXCLUDED.usdt_received,
       fees_usdt = EXCLUDED.fees_usdt,
       pnl_usdt = EXCLUDED.pnl_usdt,
       fact_net_pct = EXCLUDED.fact_net_pct,
       completed_at = EXCLUDED.completed_at,
       transit_ms = EXCLUDED.transit_ms,
       match_meta_json = EXCLUDED.match_meta_json,
       updated_at = now()`,
    [
      status,
      asset,
      trade.buy_exchange,
      trade.sell_exchange,
      trade.network,
      episodeId,
      spent > 0 ? spent : null,
      received,
      fees > 0 ? fees : null,
      pnl,
      factNet,
      trade.started_at,
      completedAt,
      transitMs,
      JSON.stringify({
        guided_trade_id: trade.id,
        guided_state: trade.guided_state,
        mode: trade.mode,
        symbol: trade.symbol,
        notional_usdt: trade.notional_usdt,
        legs: trade.legs,
      }),
      trade.id,
    ],
  );
}
