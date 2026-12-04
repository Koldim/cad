import type { SpotOrder, SpotOrderStatus } from "./types.js";
import { SpotApiError } from "./types.js";

/** Backoff after failed poll attempt `i` (0-based): 50 → 100 → 200ms. */
export function fillPollDelayMs(attemptIndex: number): number {
  if (attemptIndex <= 0) return 50;
  if (attemptIndex === 1) return 100;
  return 200;
}

export function isTerminalStatus(status: SpotOrderStatus): boolean {
  return (
    status === "Filled" ||
    status === "Cancelled" ||
    status === "Rejected" ||
    status === "PartiallyFilledCanceled"
  );
}

/** Place-body / poll: treat as done for Legs ack. */
export function isFillPollDone(order: SpotOrder): boolean {
  if (isTerminalStatus(order.status)) return true;
  return order.filledQty > 0 && order.status !== "New";
}

export async function pollOrderFill(
  fetch: () => Promise<SpotOrder | null>,
  clientOrderId: string,
  attempts = 25,
): Promise<SpotOrder> {
  for (let i = 0; i < attempts; i++) {
    const order = await fetch();
    if (order && isFillPollDone(order)) return order;
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, fillPollDelayMs(i)));
    }
  }
  const last = await fetch();
  if (last) return last;
  throw new SpotApiError(`order timeout: ${clientOrderId}`);
}
