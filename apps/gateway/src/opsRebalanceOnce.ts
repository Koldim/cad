/**
 * One-shot ops: sell idle alts ≥ $0.5, then live USDT equalize 1/N.
 * Usage (in gateway container):
 *   node dist/opsRebalanceOnce.js
 */
import pg from "pg";
import { Redis } from "ioredis";
import { runManualEqualize } from "./equalizeManual.js";
import { sellFreeAltOnExchange } from "./inventoryRecover.js";
import { forceBalancePoll, readAggregate } from "./trades.js";
import { opsLog } from "./opsLog.js";

/** CORE4×midas2 top7 — intentional Legs float; never ops-rebalance sell. */
const MIDAS2_CORE4 = new Set(["bybit", "okx", "gate", "bingx"]);
const MIDAS2_ASSETS = new Set([
  "WLD",
  "INJ",
  "TIA",
  "STX",
  "NEAR",
  "SAND",
  "OP",
]);

async function main(): Promise<void> {
  const masterKey = process.env.MASTER_KEY;
  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL ?? "redis://redis:6379";
  if (!masterKey || !databaseUrl) {
    throw new Error("MASTER_KEY / DATABASE_URL required");
  }

  const db = new pg.Pool({ connectionString: databaseUrl });
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });

  try {
    // Enable live equalize for this run only.
    await db.query(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES
         ('guided_round_equalize_execute', 'true'::jsonb, now()),
         ('equalize_shadow_only', 'false'::jsonb, now()),
         ('equalize_max_fee_usdt', '2'::jsonb, now())
       ON CONFLICT (key) DO UPDATE
         SET value_json = EXCLUDED.value_json, updated_at = now()`,
    );

    const prev = (await readAggregate(redis))?.taken_at ?? 0;
    await forceBalancePoll(redis, "ops", prev);
    const agg = await readAggregate(redis);
    console.log(
      "equity",
      agg?.total_equity_usdt,
      "exchanges",
      Object.fromEntries(
        Object.entries(agg?.exchanges ?? {}).map(([ex, row]) => {
          const usdt = row.assets?.find((a) => a.asset === "USDT");
          return [ex, Number(usdt?.free) || 0];
        }),
      ),
    );

    const sellResults = [];
    for (const [exchange, row] of Object.entries(agg?.exchanges ?? {})) {
      for (const a of row.assets ?? []) {
        const asset = (a.asset ?? "").toUpperCase();
        if (!asset || asset === "USDT") continue;
        if (MIDAS2_CORE4.has(exchange) && MIDAS2_ASSETS.has(asset)) {
          console.log(`skip midas2 float ${exchange} ${asset}`);
          continue;
        }
        const usdtValue = Number(a.usdt_value) || 0;
        if (usdtValue < 0.5) continue;
        console.log(`sell ${exchange} ${asset} ~$${usdtValue.toFixed(2)}`);
        const r = await sellFreeAltOnExchange({
          db,
          redis,
          masterKey,
          userId: "ops",
          exchange: exchange as
            | "bybit"
            | "gate"
            | "bingx"
            | "okx"
            | "kucoin"
            | "bitunix"
            | "coinw"
            | "phemex"
            | "xt"
            | "blofin",
          asset,
          minUsdt: 0.5,
          tag: "ops",
        });
        sellResults.push(r);
        console.log("  →", r);
      }
    }

    const prev2 = (await readAggregate(redis))?.taken_at ?? 0;
    await forceBalancePoll(redis, "ops", prev2);

    const eq = await runManualEqualize({
      db,
      redis,
      masterKey,
      userId: "ops",
      execute: true,
    });
    console.log("equalize", JSON.stringify(eq, null, 2));
    opsLog({
      scope: "equalize",
      message: "ops rebalance once done",
      meta: { sellResults, equalize: eq },
    });
  } finally {
    // Restore safe defaults (shadow equalize).
    await db.query(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES
         ('guided_round_equalize_execute', 'false'::jsonb, now()),
         ('equalize_shadow_only', 'true'::jsonb, now())
       ON CONFLICT (key) DO UPDATE
         SET value_json = EXCLUDED.value_json, updated_at = now()`,
    );
    await db.end();
    redis.disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
