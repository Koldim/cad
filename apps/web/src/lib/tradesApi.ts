import type { ExecutedTrade, PnlSummary, SpreadRow } from "@cad/shared";
import { gatewayHttp } from "./apiBase";

function headers(accessToken?: string | null): HeadersInit {
  const h: HeadersInit = { "content-type": "application/json" };
  if (accessToken) h.Authorization = `Bearer ${accessToken}`;
  return h;
}

export async function takeTrade(
  spread: SpreadRow,
  notionalUsdt: number,
  accessToken?: string | null,
): Promise<{ trade: ExecutedTrade } | { error: string; message: string; trade?: ExecutedTrade }> {
  const res = await fetch(`${gatewayHttp()}/api/trades/take`, {
    method: "POST",
    credentials: "include",
    headers: headers(accessToken),
    body: JSON.stringify({
      spread_id: spread.id,
      symbol: spread.symbol,
      buy_exchange: spread.buy_exchange,
      sell_exchange: spread.sell_exchange,
      notional_usdt: notionalUsdt,
      net_pct: spread.net_pct,
    }),
  });
  const data = (await res.json()) as {
    trade?: ExecutedTrade;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "take_failed",
      message: data.message ?? "Не удалось взять в работу",
      trade: data.trade,
    };
  }
  return { trade: data.trade! };
}

export async function endTrade(
  id: string,
  action: "complete" | "abandon" | "fail",
  accessToken?: string | null,
): Promise<{
  trade: ExecutedTrade;
  pnl: PnlSummary;
} | { error: string; message: string }> {
  const res = await fetch(`${gatewayHttp()}/api/trades/${id}/${action}`, {
    method: "POST",
    credentials: "include",
    headers: headers(accessToken),
    body: "{}",
  });
  const data = (await res.json()) as {
    trade?: ExecutedTrade;
    pnl?: PnlSummary;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      error: data.error ?? "end_failed",
      message: data.message ?? "Не удалось завершить сделку",
    };
  }
  return { trade: data.trade!, pnl: data.pnl! };
}

export async function patchTradeChecklist(
  id: string,
  checklist: Record<string, boolean>,
  accessToken?: string | null,
): Promise<ExecutedTrade | null> {
  const res = await fetch(`${gatewayHttp()}/api/trades/${id}`, {
    method: "PATCH",
    credentials: "include",
    headers: headers(accessToken),
    body: JSON.stringify({ checklist }),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { trade?: ExecutedTrade };
  return data.trade ?? null;
}
