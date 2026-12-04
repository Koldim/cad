export interface GatewayConfig {
  redisUrl: string;
  databaseUrl: string;
  host: string;
  port: number;
  pushIntervalMs: number;
  corsOrigin: string | string[] | true;
  wsPath: string;
  referenceNotionalUsdt: number;
  referenceNotionalMode: "auto" | "fixed";
  masterKey: string;
  cookieSecure: boolean;
  seedAdminLogin: string;
  seedAdminPassword: string;
  seedOperatorLogin: string;
  seedOperatorPassword: string;
}

export function loadConfig(): GatewayConfig {
  const corsRaw = process.env.CORS_ORIGIN ?? "http://localhost:4321";
  const corsOrigin =
    corsRaw === "*"
      ? true
      : corsRaw.includes(",")
        ? corsRaw.split(",").map((s) => s.trim())
        : corsRaw;

  const masterKey =
    process.env.MASTER_KEY ?? "change-me-generate-with-openssl-rand-hex-32";
  if (masterKey.startsWith("change-me")) {
    console.warn(
      "[gateway] WARNING: MASTER_KEY is still the placeholder — set a real key before production",
    );
  }

  return {
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    databaseUrl:
      process.env.DATABASE_URL ?? "postgres://cad:cad@127.0.0.1:5432/cad",
    host: process.env.GATEWAY_HOST ?? "0.0.0.0",
    port: Number(process.env.GATEWAY_PORT ?? 3001),
    pushIntervalMs: Number(process.env.PUSH_INTERVAL_MS ?? 400),
    corsOrigin,
    wsPath: process.env.WS_PATH ?? "/ws",
    referenceNotionalUsdt: Number(process.env.REFERENCE_NOTIONAL_USDT ?? 500),
    referenceNotionalMode:
      process.env.REFERENCE_NOTIONAL_MODE === "auto" ? "auto" : "fixed",
    masterKey,
    cookieSecure: process.env.COOKIE_SECURE === "true",
    seedAdminLogin:
      process.env.SEED_ADMIN_LOGIN ??
      process.env.SEED_ADMIN_EMAIL ??
      "admin@local",
    seedAdminPassword: process.env.SEED_ADMIN_PASSWORD ?? "change-me",
    seedOperatorLogin:
      process.env.SEED_OPERATOR_LOGIN ??
      process.env.SEED_OPERATOR_EMAIL ??
      "operator@local",
    seedOperatorPassword: process.env.SEED_OPERATOR_PASSWORD ?? "change-me",
  };
}
