import type { ExchangeId } from "@cad/shared";
import type { RawBalance } from "./enrich.js";

/** Deterministic-ish mock balances for demos without API keys. */
export function mockRawBalances(exchange: ExchangeId): RawBalance[] {
  const skew =
    exchange === "bybit"
      ? 1
      : exchange === "gate"
        ? 0.85
        : exchange === "okx"
          ? 0.9
          : 1.15;
  return [
    { asset: "USDT", free: 1200 * skew, locked: 50 * skew },
    { asset: "BTC", free: 0.015 * skew, locked: 0.001 },
    { asset: "ETH", free: 0.4 * skew, locked: 0.02 },
    { asset: "SOL", free: 12 * skew, locked: 0 },
  ];
}
