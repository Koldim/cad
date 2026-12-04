import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export type OpsLevel = "info" | "warn" | "error";

export type OpsEvent = {
  level?: OpsLevel;
  /** Subsystem: rounds | spot | wallet | matcher | analytics */
  scope: string;
  message: string;
  tradeId?: string;
  exchange?: string;
  symbol?: string;
  phase?: string;
  err?: unknown;
  meta?: Record<string, unknown>;
};

function rootDir(): string {
  return process.env.CAD_ROOT ?? path.resolve(process.cwd(), "../..");
}

function errFields(err: unknown): Record<string, unknown> {
  if (err == null) return {};
  if (err instanceof Error) {
    return {
      err_name: err.name,
      err_message: err.message.slice(0, 500),
    };
  }
  return { err_message: String(err).slice(0, 500) };
}

/**
 * Structured ops log for incident localization.
 * - stdout JSON line (picked up by .logs/gateway.log)
 * - append to CAD_ROOT/.logs/ops.jsonl
 */
export function opsLog(event: OpsEvent): void {
  const level = event.level ?? "info";
  const row: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    scope: event.scope,
    message: event.message,
  };
  if (event.tradeId) row.tradeId = event.tradeId;
  if (event.exchange) row.exchange = event.exchange;
  if (event.symbol) row.symbol = event.symbol;
  if (event.phase) row.phase = event.phase;
  if (event.meta) {
    for (const [k, v] of Object.entries(event.meta)) {
      if (v !== undefined) row[k] = v;
    }
  }
  Object.assign(row, errFields(event.err));

  const line = JSON.stringify(row);
  const prefix = `[ops:${event.scope}]`;
  if (level === "error") console.error(prefix, line);
  else if (level === "warn") console.warn(prefix, line);
  else console.log(prefix, line);

  const file = path.join(rootDir(), ".logs", "ops.jsonl");
  void mkdir(path.dirname(file), { recursive: true })
    .then(() => appendFile(file, `${line}\n`, "utf8"))
    .catch(() => undefined);
}

export function opsError(
  scope: string,
  message: string,
  err: unknown,
  extra?: Omit<OpsEvent, "scope" | "message" | "err" | "level">,
): void {
  opsLog({ ...extra, scope, message, err, level: "error" });
}
