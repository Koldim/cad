#!/usr/bin/env node
/**
 * Apply SQL migrations from ./migrations against DATABASE_URL.
 * Tracks applied files in schema_migrations so re-runs are safe
 * (older exchange CHECK migrations are NOT idempotent when re-applied).
 */
import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const url = process.env.DATABASE_URL ?? "postgres://cad:cad@localhost:5432/cad";

const dir = join(root, "migrations");
const files = (await readdir(dir))
  .filter((f) => f.endsWith(".sql") && !f.startsWith("._"))
  .sort();

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  for (const file of files) {
    const already = await client.query(
      `SELECT 1 FROM schema_migrations WHERE id = $1`,
      [file],
    );
    if (already.rowCount) {
      console.log(`Skip ${file}`);
      continue;
    }
    const sql = await readFile(join(dir, file), "utf8");
    console.log(`Applying ${file}...`);
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query(`INSERT INTO schema_migrations (id) VALUES ($1)`, [
        file,
      ]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
  console.log("Migrations OK");
} finally {
  await client.end();
}
