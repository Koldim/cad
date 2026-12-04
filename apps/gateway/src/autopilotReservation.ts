/**
 * AP6 — budget reservation so async rounds don't double-spend free USDT.
 */
import type { Redis } from "ioredis";
import type { CadProcess } from "./autopilotProcesses.js";
import { listProcesses } from "./autopilotProcesses.js";

const KEY = "autopilot:reserved_usdt";

export type ReservationMap = Partial<Record<string, number>>;

/** USDT reserved on an exchange by active processes (buy venue + fee buffer). */
export async function computeReservedUsdt(
  redis: Redis,
  feeBufferUsdt: number,
  processes?: CadProcess[],
): Promise<ReservationMap> {
  const procs = processes ?? (await listProcesses(redis));
  const out: ReservationMap = {};
  for (const p of procs) {
    if (
      p.kind !== "veto_pending" &&
      p.kind !== "guided_round" &&
      p.kind !== "aborting"
    ) {
      continue;
    }
    const buy = p.buy_exchange.toLowerCase();
    const amt = Math.max(0, Number(p.amount_usdt) || 0) + Math.max(0, feeBufferUsdt);
    out[buy] = (out[buy] ?? 0) + amt;
  }
  await redis.set(KEY, JSON.stringify(out), "EX", 120);
  return out;
}

export function availableUsdt(
  free: number,
  reserved: number | undefined,
): number {
  return Math.max(0, free - (reserved ?? 0));
}

/** True if another active process already holds same (asset,buy,sell). */
export function hasDuplicateRoute(
  processes: CadProcess[],
  symbol: string,
  buy: string,
  sell: string,
  exceptProcessId?: string,
): boolean {
  const asset = (symbol.split("/")[0] ?? symbol).toUpperCase();
  const b = buy.toLowerCase();
  const s = sell.toLowerCase();
  return processes.some((p) => {
    if (exceptProcessId && p.id === exceptProcessId) return false;
    if (
      p.kind !== "veto_pending" &&
      p.kind !== "guided_round" &&
      p.kind !== "aborting"
    ) {
      return false;
    }
    const pa = (p.symbol.split("/")[0] ?? p.symbol).toUpperCase();
    return (
      pa === asset &&
      p.buy_exchange.toLowerCase() === b &&
      p.sell_exchange.toLowerCase() === s
    );
  });
}
