import { randomBytes, randomInt } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import type pg from "pg";
import { hashToken, newSessionToken } from "./crypto.js";
import { audit, type UserRow } from "./db.js";

export type SessionUser = {
  id: string;
  email: string; // login identifier (column name historical)
  role: "operator" | "admin";
  locale: string;
  timezone: string;
};

declare module "fastify" {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

const COOKIE = "cad_session";
const SESSION_DAYS = 7;
const BCRYPT_ROUNDS = 12;
const GENERIC_LOGIN_ERR = "Неверный логин или пароль";

export async function resolveSession(
  db: pg.Pool,
  token: string | undefined,
): Promise<SessionUser | null> {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const { rows } = await db.query<{
    id: string;
    email: string;
    role: "operator" | "admin";
    locale: string;
    timezone: string;
  }>(
    `SELECT u.id, u.email, u.role, u.locale, u.timezone
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

export function readSessionToken(req: FastifyRequest): string | undefined {
  const cookies = (req as FastifyRequest & { cookies?: Record<string, string> })
    .cookies;
  const fromCookie = cookies?.[COOKIE];
  if (fromCookie) return fromCookie;
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const t = auth.slice(7).trim();
    if (t) return t;
  }
  return undefined;
}

export async function requireAuth(
  req: FastifyRequest,
  reply: FastifyReply,
  db: pg.Pool,
): Promise<SessionUser | null> {
  const token = readSessionToken(req);
  const user = await resolveSession(db, token);
  if (!user) {
    reply.code(401).send({ error: "unauthorized", message: "Требуется вход" });
    return null;
  }
  req.user = user;
  return user;
}

export async function requireAdmin(
  req: FastifyRequest,
  reply: FastifyReply,
  db: pg.Pool,
): Promise<SessionUser | null> {
  const user = await requireAuth(req, reply, db);
  if (!user) return null;
  if (user.role !== "admin") {
    reply.code(403).send({ error: "forbidden", message: "Только админ" });
    return null;
  }
  return user;
}

function genLogin(): string {
  return `u_${randomBytes(4).toString("hex")}`;
}

function genPassword(): string {
  const core = randomBytes(9).toString("base64url");
  return `${core}-${randomInt(10, 99)}*${String.fromCharCode(65 + randomInt(0, 26))}`;
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  db: pg.Pool,
): Promise<void> {
  app.post<{ Body: { login?: string; email?: string; password?: string } }>(
    "/api/auth/login",
    async (req, reply) => {
      const login = (req.body?.login ?? req.body?.email ?? "")
        .trim()
        .toLowerCase();
      const password = req.body?.password ?? "";
      if (!login || !password) {
        return reply.code(400).send({ error: "Логин и пароль обязательны" });
      }

      const { rows } = await db.query<UserRow>(
        `SELECT id, email, role, password_hash, locale, timezone FROM users WHERE email = $1`,
        [login],
      );
      const user = rows[0];
      const ok =
        !!user && (await bcrypt.compare(password, user.password_hash));
      if (!ok) {
        // Do not reveal whether login exists; never log password.
        await audit(db, null, "login_failed", { reason: "invalid" });
        return reply.code(401).send({ error: GENERIC_LOGIN_ERR });
      }

      const token = newSessionToken();
      const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
      await db.query(
        `INSERT INTO sessions (user_id, token_hash, expires_at, ip, user_agent)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          user.id,
          hashToken(token),
          expires.toISOString(),
          req.ip,
          String(req.headers["user-agent"] ?? "").slice(0, 300),
        ],
      );
      await audit(db, user.id, "login", { role: user.role });

      reply.setCookie(COOKIE, token, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.COOKIE_SECURE === "true",
        expires,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          locale: user.locale,
          timezone: user.timezone,
        },
        access_token: token,
      };
    },
  );

  app.post("/api/auth/logout", async (req, reply) => {
    const token = readSessionToken(req);
    if (token) {
      await db.query(`DELETE FROM sessions WHERE token_hash = $1`, [
        hashToken(token),
      ]);
    }
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", async (req, reply) => {
    const user = await requireAuth(req, reply, db);
    if (!user) return;
    return { user };
  });
}

/** Admin-only: create operator/admin with generated login+password (shown once). */
export async function registerUserAdminRoutes(
  app: FastifyInstance,
  db: pg.Pool,
): Promise<void> {
  app.get("/api/admin/users", async (req, reply) => {
    const admin = await requireAdmin(req, reply, db);
    if (!admin) return;
    const { rows } = await db.query<{
      id: string;
      email: string;
      role: string;
      created_at: string;
    }>(
      `SELECT id, email, role, created_at FROM users ORDER BY created_at ASC`,
    );
    return {
      users: rows.map((r) => ({
        id: r.id,
        login: r.email,
        role: r.role,
        created_at: r.created_at,
      })),
    };
  });

  app.post<{ Body: { role?: string } }>(
    "/api/admin/users",
    async (req, reply) => {
      const admin = await requireAdmin(req, reply, db);
      if (!admin) return;
      const role =
        req.body?.role === "admin" ? "admin" : ("operator" as const);

      let login = genLogin();
      for (let i = 0; i < 5; i++) {
        const { rows } = await db.query(`SELECT 1 FROM users WHERE email = $1`, [
          login,
        ]);
        if (!rows.length) break;
        login = genLogin();
      }
      const password = genPassword();
      const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO users (email, role, password_hash)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [login, role, hash],
      );
      await audit(db, admin.id, "user_create", { login, role });
      // Password returned once — never logged.
      return {
        ok: true,
        user: {
          id: rows[0]!.id,
          login,
          role,
          password,
        },
      };
    },
  );
}

export async function seedUsers(
  db: pg.Pool,
  opts: {
    adminLogin: string;
    adminPassword: string;
    operatorLogin: string;
    operatorPassword: string;
  },
): Promise<void> {
  const upsert = async (
    login: string,
    password: string,
    role: "admin" | "operator",
  ) => {
    if (!login || !password) return;
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await db.query(
      `INSERT INTO users (email, role, password_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role`,
      [login.toLowerCase(), role, hash],
    );
  };
  await upsert(opts.adminLogin, opts.adminPassword, "admin");
  await upsert(opts.operatorLogin, opts.operatorPassword, "operator");
  console.log(
    `[gateway] seed users: admin=${opts.adminLogin} operator=${opts.operatorLogin}`,
  );
}

export { COOKIE };
