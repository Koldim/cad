import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { requireAuth } from "./auth.js";
import {
  listDeposits,
  listFills,
  listIngestStatus,
  listRoundTrips,
  listWithdrawals,
  outcomeCounts,
  parseOutcomeFilters,
} from "./outcomesStore.js";

/** Read API for archived exchange legs + reconstructed round_trips. */
export function registerOutcomesRoutes(app: FastifyInstance, db: pg.Pool): void {
  app.get("/api/outcomes/status", async () => {
    const [counts, ingest] = await Promise.all([
      outcomeCounts(db),
      listIngestStatus(db),
    ]);
    return { ok: true, counts, ingest };
  });

  app.get("/api/outcomes/fills", async (req) => {
    const filters = parseOutcomeFilters(req.query as Record<string, unknown>);
    const { items, total } = await listFills(db, filters);
    return { fills: items, total, filters };
  });

  app.get("/api/outcomes/withdrawals", async (req) => {
    const filters = parseOutcomeFilters(req.query as Record<string, unknown>);
    const { items, total } = await listWithdrawals(db, filters);
    return { withdrawals: items, total, filters };
  });

  app.get("/api/outcomes/deposits", async (req) => {
    const filters = parseOutcomeFilters(req.query as Record<string, unknown>);
    const { items, total } = await listDeposits(db, filters);
    return { deposits: items, total, filters };
  });

  app.get("/api/outcomes/rounds", async (req) => {
    const filters = parseOutcomeFilters(req.query as Record<string, unknown>);
    const { items, total } = await listRoundTrips(db, filters);
    return { rounds: items, total, filters };
  });

  app.patch<{
    Params: { id: string };
    Body: { operator_tag?: string | null };
  }>("/api/outcomes/rounds/:id", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    const tag = req.body?.operator_tag;
    const allowed = ["not_ours", "partial", "reject_match", null, ""];
    if (tag !== undefined && !allowed.includes(tag as string | null)) {
      return reply.code(400).send({
        error: "invalid_tag",
        message: "Тег: not_ours | partial | reject_match | null",
      });
    }
    const value = !tag ? null : tag;
    const { rows } = await db.query(
      `UPDATE round_trips
       SET operator_tag = $2, updated_at = now()
       WHERE id = $1
       RETURNING id, operator_tag`,
      [req.params.id, value],
    );
    if (!rows[0]) {
      return reply.code(404).send({ error: "not_found", message: "Круг не найден" });
    }
    return { ok: true, id: rows[0].id, operator_tag: rows[0].operator_tag };
  });
}
