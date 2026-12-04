import type {
  ExchangeId,
  ExchangeStatus,
  OrderBook,
} from "@cad/shared";

export interface ExchangeAdapter {
  readonly id: ExchangeId;
  start(): void;
  stop(): void;
}

export type BookHandler = (book: OrderBook) => void | Promise<void>;
export type StatusHandler = (status: ExchangeStatus) => void | Promise<void>;
export type HeartbeatHandler = (exchange: ExchangeId) => void | Promise<void>;

export function backoffMs(attempt: number): number {
  const base = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
  return base + Math.floor(Math.random() * 400);
}

export function parseLevels(
  rows: Array<[string | number, string | number]> | undefined,
  side: "bid" | "ask",
): { price: number; qty: number }[] {
  if (!rows?.length) return [];
  const levels = rows
    .map(([p, q]) => ({ price: Number(p), qty: Number(q) }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.qty) && l.qty > 0);
  levels.sort((a, b) =>
    side === "bid" ? b.price - a.price : a.price - b.price,
  );
  return levels;
}
