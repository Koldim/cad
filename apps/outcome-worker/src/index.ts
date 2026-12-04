import http from "node:http";
import { RedisChannels } from "@cad/shared";
import { Redis } from "ioredis";
import pg from "pg";
import { loadConfig } from "./config.js";
import { loadCredentials } from "./credentials.js";
import { pollExchange } from "./poll.js";
import { listPollStatuses } from "./store.js";

/**
 * Read-only outcome ingest worker.
 * Polls fills / withdrawals / deposits. Never places orders or withdraws.
 */
async function main(): Promise<void> {
  const cfg = loadConfig();
  const db = new pg.Pool({ connectionString: cfg.databaseUrl, max: 4 });
  const sub = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });

  try {
    await db.query("SELECT 1");
  } catch (err) {
    console.error(
      "[outcome] postgres required",
      err instanceof Error ? err.message : err,
    );
    process.exit(1);
  }

  const health = {
    ready: false,
    lastPollAt: 0,
    errors: {} as Record<string, string | null>,
    creds: 0,
  };

  const server = http.createServer(async (req, res) => {
    if (req.url?.split("?")[0] === "/healthz") {
      let statuses: unknown[] = [];
      try {
        statuses = await listPollStatuses(db);
      } catch {
        /* table may not exist yet */
      }
      const h = health;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "outcome-worker",
          ready: h.ready,
          last_poll_at: h.lastPollAt,
          credentials: h.creds,
          errors: h.errors,
          statuses,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(cfg.healthPort, "127.0.0.1", () => {
    console.log(`[outcome] health on :${cfg.healthPort}`);
  });

  let polling = false;
  const pollOnce = async (reason: string) => {
    if (polling) {
      console.log(`[outcome] skip poll (${reason}) — already running`);
      return;
    }
    polling = true;
    try {
      console.log(`[outcome] poll (${reason})`);
      const creds = await loadCredentials(db, cfg.masterKey);
      health.creds = creds.size;

      if (creds.size === 0) {
        console.log(
          "[outcome] no encrypted CEX keys — idle (paste read-only keys in Admin)",
        );
        health.ready = true;
        health.lastPollAt = Date.now();
        return;
      }

      for (const exchange of cfg.enabledExchanges) {
        const c = creds.get(exchange);
        if (!c) {
          health.errors[exchange] = "no credentials";
          continue;
        }
        try {
          await pollExchange(db, exchange, c, cfg.lookbackDays, cfg.symbols);
          health.errors[exchange] = null;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          health.errors[exchange] = msg;
          console.warn(`[outcome] ${exchange} poll error`, msg);
        }
      }

      health.ready = true;
      health.lastPollAt = Date.now();
    } finally {
      polling = false;
    }
  };

  await sub.subscribe(RedisChannels.credentials, RedisChannels.balancesCmd);
  sub.on("message", (ch) => {
    if (ch === RedisChannels.credentials) {
      void pollOnce("credentials");
      return;
    }
    void pollOnce("force");
  });

  await pollOnce("boot");
  setInterval(() => {
    void pollOnce("interval");
  }, cfg.pollMs);

  console.log(
    `[outcome] worker up poll=${cfg.pollMs}ms lookback=${cfg.lookbackDays}d health=:${cfg.healthPort} exchanges=${cfg.enabledExchanges.join(",")}`,
  );
}

main().catch((err) => {
  console.error("[outcome] fatal", err);
  process.exit(1);
});
