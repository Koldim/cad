import type { DepthQuote, ExchangeId } from "@cad/shared";
import { gatewayHttp } from "./apiBase";

/** Includes $100 for micro-budget checks before larger rungs. */
export const DEPTH_NOTIONALS = [100, 500, 2000, 5000, 10_000] as const;

export type SpreadQuoteResponse = {
  symbol: string;
  buy_exchange: ExchangeId;
  sell_exchange: ExchangeId;
  withdraw_fee_usdt: number | null;
  book_ts: number;
  quotes: DepthQuote[];
};

export async function fetchDepthQuotes(params: {
  buyExchange: ExchangeId;
  sellExchange: ExchangeId;
  symbol: string;
  withdrawFeeUsdt?: number | null;
  accessToken?: string | null;
  notionals?: number[];
}): Promise<SpreadQuoteResponse> {
  const headers: HeadersInit = { "content-type": "application/json" };
  if (params.accessToken) {
    headers.Authorization = `Bearer ${params.accessToken}`;
  }
  const res = await fetch(`${gatewayHttp()}/api/spreads/quote`, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify({
      buy_exchange: params.buyExchange,
      sell_exchange: params.sellExchange,
      symbol: params.symbol,
      notionals: params.notionals ?? [...DEPTH_NOTIONALS],
      withdraw_fee_usdt: params.withdrawFeeUsdt ?? null,
    }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      message?: string;
      error?: string;
    };
    throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as SpreadQuoteResponse;
}
