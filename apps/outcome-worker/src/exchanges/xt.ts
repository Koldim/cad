import { createHmac } from "node:crypto";
import { fromXtSymbol, toXtSymbol, type DepositLeg, type FillLeg, type WithdrawLeg } from "@cad/shared";
import type { Creds } from "../credentials.js";
import {
  assetFromSymbol,
  mapFillSide,
  mapTransferStatus,
  msFromSecOrMs,
  num,
  str,
} from "../normalize.js";

const BASE = "https://sapi.xt.com";
const RECV_WINDOW = "60000";

function sign(
  secret: string,
  apiKey: string,
  timestamp: string,
  method: string,
  path: string,
  bodyOrQuery: string,
): string {
  let payload =
    `xt-validate-algorithms=HmacSHA256&xt-validate-appkey=${apiKey}` +
    `&xt-validate-recvwindow=${RECV_WINDOW}&xt-validate-timestamp=${timestamp}` +
    `#${method}#${path}`;
  if (bodyOrQuery) payload += `#${bodyOrQuery}`;
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function sortedQueryRaw(query: Record<string, string>): string {
  return Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join("&");
}

async function xtGet(
  creds: Creds,
  path: string,
  query: Record<string, string> = {},
): Promise<unknown> {
  const timestamp = String(Date.now());
  const qsRaw = sortedQueryRaw(query);
  const signature = sign(
    creds.apiSecret,
    creds.apiKey,
    timestamp,
    "GET",
    path,
    qsRaw,
  );
  const urlQs = Object.keys(query)
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`,
    )
    .join("&");
  const url = urlQs ? `${BASE}${path}?${urlQs}` : `${BASE}${path}`;
  const res = await fetch(url, {
    headers: {
      "xt-validate-algorithms": "HmacSHA256",
      "xt-validate-appkey": creds.apiKey,
      "xt-validate-recvwindow": RECV_WINDOW,
      "xt-validate-timestamp": timestamp,
      "xt-validate-signature": signature,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { rc?: number; mc?: string; result?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new Error(`xt HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status >= 400 || json.rc !== 0) {
    throw new Error(
      `xt ${json.rc ?? res.status}: ${json.mc ?? text.slice(0, 200)}`,
    );
  }
  return json.result;
}

function itemsOf(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
  if (data && typeof data === "object") {
    const items = (data as { items?: unknown }).items;
    if (Array.isArray(items)) return items as Array<Record<string, unknown>>;
  }
  return [];
}

function mapDwStatus(raw: unknown): ReturnType<typeof mapTransferStatus> {
  const u = String(raw ?? "").toUpperCase();
  if (u === "SUCCESS" || u === "COMPLETED") return "success";
  if (
    u === "FAIL" ||
    u === "FAILED" ||
    u === "REJECTED" ||
    u === "CANCEL" ||
    u === "CANCELED" ||
    u === "CANCELLED"
  ) {
    return "cancelled";
  }
  if (u === "SUBMIT" || u === "REVIEW" || u === "AUDITING" || u === "PENDING") {
    return "pending";
  }
  return mapTransferStatus(raw);
}

export async function fetchXtFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
  symbols: string[],
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  const uniq = [...new Set(symbols.map((s) => toXtSymbol(s)).filter(Boolean))].slice(
    0,
    40,
  );

  for (const symbol of uniq) {
    try {
      const data = await xtGet(creds, "/v4/trade", {
        bizType: "SPOT",
        symbol,
        startTime: String(fromMs),
        endTime: String(toMs),
        limit: "100",
      });
      for (const r of itemsOf(data)) {
        const ts = msFromSecOrMs(r.time);
        if (ts && (ts < fromMs || ts > toMs)) continue;
        const sym = fromXtSymbol(str(r.symbol) || symbol);
        const qty = num(r.quantity);
        const price = num(r.price);
        const side = mapFillSide(str(r.orderSide ?? r.side) || "BUY");
        const id = str(r.tradeId) || `${str(r.orderId)}:${ts}:${qty}`;
        if (!id || !(qty > 0)) continue;
        out.push({
          exchange: "xt",
          exchange_trade_id: id,
          order_id: str(r.orderId) || null,
          symbol: sym,
          asset: assetFromSymbol(sym),
          side,
          price,
          qty,
          quote_qty: num(r.quoteQty) || qty * price,
          fee: Math.abs(num(r.fee)),
          fee_asset: str(r.feeCurrency).toUpperCase() || null,
          is_maker: str(r.takerMaker).toUpperCase() === "MAKER",
          executed_at: ts,
          raw: r,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not found|symbol|invalid/i.test(msg)) {
        console.warn(`[xt] fills ${symbol}: ${msg}`);
      }
    }
  }
  return out;
}

export async function fetchXtWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const data = await xtGet(creds, "/v4/withdraw/history", {
    startTime: String(fromMs),
    endTime: String(toMs),
    limit: "100",
  });
  return itemsOf(data)
    .map((r) => {
      const id = str(r.id);
      return {
        exchange: "xt" as const,
        exchange_withdraw_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: r.fee != null && r.fee !== "" ? num(r.fee) : null,
        fee_asset: str(r.currency).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.transactionId) || null,
        to_address: str(r.address) || null,
        status: mapDwStatus(r.status),
        created_at: msFromSecOrMs(r.createdTime),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchXtDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const data = await xtGet(creds, "/v4/deposit/history", {
    startTime: String(fromMs),
    endTime: String(toMs),
    limit: "100",
  });
  return itemsOf(data)
    .map((r) => {
      const id =
        str(r.id) || `${str(r.transactionId)}:${str(r.createdTime)}`;
      return {
        exchange: "xt" as const,
        exchange_deposit_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: null,
        fee_asset: null,
        chain: str(r.chain) || null,
        txid: str(r.transactionId) || null,
        to_address: str(r.address) || null,
        status: mapDwStatus(r.status),
        created_at: msFromSecOrMs(r.createdTime),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}
