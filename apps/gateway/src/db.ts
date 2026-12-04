import pg from "pg";

let pool: pg.Pool | null = null;

export function getPool(databaseUrl: string): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export type UserRow = {
  id: string;
  email: string;
  role: "operator" | "admin";
  password_hash: string;
  locale: string;
  timezone: string;
};

export async function audit(
  db: pg.Pool,
  userId: string | null,
  action: string,
  meta: Record<string, unknown> = {},
): Promise<void> {
  // Never put secrets in meta
  await db.query(
    `INSERT INTO audit_log (user_id, action, meta_json) VALUES ($1, $2, $3::jsonb)`,
    [userId, action, JSON.stringify(meta)],
  );
}
