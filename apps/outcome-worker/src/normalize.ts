import type { FillSide, TransferStatus } from "@cad/shared";

export function num(v: unknown, fallback = 0): number {
  if (v == null || v === "") return fallback;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function str(v: unknown): string {
  if (v == null) return "";
  return String(v);
}

export function assetFromSymbol(symbol: string): string {
  const s = symbol.toUpperCase().replace(/[-_]/g, "");
  if (s.endsWith("USDT")) return s.slice(0, -4);
  if (s.endsWith("USDC")) return s.slice(0, -4);
  return s;
}

export function compactSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/[-_]/g, "");
}

/** BTCUSDT → BTC-USDT (BingX). */
export function bingxSymbol(compact: string): string {
  const s = compactSymbol(compact);
  if (s.endsWith("USDT")) return `${s.slice(0, -4)}-USDT`;
  if (s.endsWith("USDC")) return `${s.slice(0, -4)}-USDC`;
  return s;
}

/** BTCUSDT → BTC_USDT (Gate). */
export function gatePair(compact: string): string {
  const s = compactSymbol(compact);
  if (s.endsWith("USDT")) return `${s.slice(0, -4)}_USDT`;
  if (s.endsWith("USDC")) return `${s.slice(0, -4)}_USDC`;
  return s;
}

export function mapFillSide(
  raw: unknown,
  isBuyer?: boolean | null,
): FillSide {
  if (typeof isBuyer === "boolean") return isBuyer ? "buy" : "sell";
  const s = str(raw).toLowerCase();
  if (s === "buy" || s === "b" || s === "bid") return "buy";
  if (s === "sell" || s === "s" || s === "ask") return "sell";
  return "buy";
}

export function mapTransferStatus(raw: unknown): TransferStatus {
  if (raw == null) return "unknown";
  if (typeof raw === "number") {
    // BingX deposit: 0 progress, 1 cannot withdraw, 6 success-ish variants; withdraw 4/5/6
    if (raw === 6 || raw === 3 || raw === 1) return "success";
    if (raw === 5 || raw === 4) return raw === 5 ? "failed" : "pending";
    if (raw === 0 || raw === 2) return "confirming";
    return "unknown";
  }
  const s = str(raw).toLowerCase();
  if (
    [
      "success",
      "succeeded",
      "done",
      "completed",
      "finish",
      "finished",
      "confirmed",
      "blockchainconfirmed",
    ].includes(s)
  ) {
    return "success";
  }
  if (["fail", "failed", "rejected", "reject"].includes(s)) return "failed";
  if (["cancel", "cancelled", "canceled"].includes(s)) return "cancelled";
  if (
    ["pending", "processing", "underreview", "auditing", "securitycheck"].includes(
      s,
    )
  ) {
    return "pending";
  }
  if (
    ["confirming", "confirmation", "blockchain", "onchain"].some((x) =>
      s.includes(x),
    )
  ) {
    return "confirming";
  }
  // Bybit numeric-as-string statuses sometimes
  if (s === "3" || s === "2") return "success";
  if (s === "0" || s === "1") return "pending";
  return "unknown";
}

export function msFromSecOrMs(v: unknown): number {
  const n = num(v, 0);
  if (!n) return Date.now();
  // Gate uses seconds; Bybit/BingX usually ms
  return n < 1e12 ? n * 1000 : n;
}
