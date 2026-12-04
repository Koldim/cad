import { createHmac, randomBytes } from "node:crypto";
import { toXtSymbol } from "@cad/shared";
import type {
  PlaceMarketBuyParams,
  PlaceMarketSellParams,
  SpotCreds,
  SpotInstrument,
  SpotOrder,
  SpotOrderSide,
  SpotOrderStatus,
} from "./types.js";
import { SpotApiError } from "./types.js";

const BASE = "https://sapi.xt.com";
const RECV_WINDOW = "60000";

/** CAD `BTC/USDT` → XT `btc_usdt` */
export function toXtSpotSymbol(symbol: string): string {
  return toXtSymbol(symbol);
}

/**
 * XT Spot v4 HMAC-SHA256 (CCXT / xt4-request-demo).
 * Payload: headers joined by & then #METHOD#path[#bodyOrQuery]
 */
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

async function xtRequest(
  creds: SpotCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const timestamp = String(Date.now());
  const bodyStr = body ? JSON.stringify(body) : "";
  const qsRaw = sortedQueryRaw(query);
  const signTail =
    method === "GET" ? qsRaw : bodyStr;
  const signature = sign(
    creds.apiSecret,
    creds.apiKey,
    timestamp,
    method,
    path,
    signTail,
  );
  const urlQs = Object.keys(query)
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`,
    )
    .join("&");
  const url = urlQs ? `${BASE}${path}?${urlQs}` : `${BASE}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      "xt-validate-algorithms": "HmacSHA256",
      "xt-validate-appkey": creds.apiKey,
      "xt-validate-recvwindow": RECV_WINDOW,
      "xt-validate-timestamp": timestamp,
      "xt-validate-signature": signature,
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr || undefined : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: { rc?: number; mc?: string; ma?: unknown; result?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`xt HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || json.rc !== 0) {
    throw new SpotApiError(
      `xt ${json.rc ?? res.status}: ${json.mc ?? text.slice(0, 200)}`,
      String(json.rc ?? res.status),
    );
  }
  return json.result;
}

function floorToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  const n = Math.floor(value / step + 1e-12) * step;
  const decimals = String(step).includes(".")
    ? String(step).split(".")[1]!.length
    : 0;
  return Number(n.toFixed(decimals));
}

function mapStatus(raw: string): SpotOrderStatus {
  const u = String(raw).toUpperCase();
  if (u === "FILLED") return "Filled";
  if (u === "CANCELED" || u === "CANCELLED") return "Cancelled";
  if (u === "REJECTED") return "Rejected";
  if (u === "PARTIALLY_FILLED") return "PartiallyFilled";
  if (u === "NEW") return "New";
  return "unknown";
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.executedQty ?? row.tradeBase ?? 0);
  const cumQuote = Number(row.tradeQuote ?? 0);
  const avgPrice = (() => {
    const avg = Number(row.avgPrice ?? 0);
    if (avg > 0) return avg;
    if (filledQty > 0 && cumQuote > 0) return cumQuote / filledQty;
    return Number(row.price ?? 0);
  })();
  const fee = Number(row.fee ?? 0);
  const sideRaw = String(row.side ?? "").toUpperCase();
  const side: SpotOrderSide = sideRaw === "SELL" ? "Sell" : "Buy";
  return {
    orderId: String(row.orderId ?? ""),
    clientOrderId: String(row.clientOrderId ?? row.orderId ?? ""),
    symbol: String(row.symbol ?? "").toLowerCase(),
    side,
    status: mapStatus(String(row.state ?? "")),
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : 0,
    cumExecValue: Number.isFinite(cumQuote)
      ? cumQuote
      : filledQty * avgPrice,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    rawStatus: String(row.state ?? ""),
  };
}

type SymbolRow = {
  symbol?: string;
  baseCurrency?: string;
  quoteCurrency?: string;
  state?: string;
  quantityPrecision?: number;
  pricePrecision?: number;
  filters?: Array<{ filter?: string; min?: string }>;
};

let symbolCache: { at: number; rows: SymbolRow[] } | null = null;

async function loadSymbols(): Promise<SymbolRow[]> {
  if (symbolCache && Date.now() - symbolCache.at < 60_000) {
    return symbolCache.rows;
  }
  const res = await fetch(`${BASE}/v4/public/symbol`, {
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as {
    rc?: number;
    result?: { symbols?: SymbolRow[] } | SymbolRow[];
  };
  if (!res.ok || json.rc !== 0) {
    throw new SpotApiError("xt: /v4/public/symbol failed");
  }
  const rows = Array.isArray(json.result)
    ? json.result
    : (json.result?.symbols ?? []);
  symbolCache = { at: Date.now(), rows };
  return rows;
}

export async function getInstrument(
  _creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  const sym = toXtSpotSymbol(symbol);
  const rows = await loadSymbols();
  const row = rows.find(
    (r) => String(r.symbol ?? "").toLowerCase() === sym,
  );
  if (!row) throw new SpotApiError(`instrument not found: ${sym}`);
  const basePrec = Number(row.quantityPrecision ?? 6);
  const quotePrec = Number(row.pricePrecision ?? 2);
  const qtyStep = basePrec >= 0 ? Number(`1e-${basePrec}`) : 0.000001;
  const tick = quotePrec >= 0 ? Number(`1e-${quotePrec}`) : 0.01;
  const quoteQty = row.filters?.find((f) => f.filter === "QUOTE_QTY");
  const qtyFilter = row.filters?.find((f) => f.filter === "QUANTITY");
  return {
    symbol: sym,
    baseCoin: String(row.baseCurrency ?? "").toUpperCase(),
    quoteCoin: String(row.quoteCurrency ?? "usdt").toUpperCase(),
    minOrderQty: Number(qtyFilter?.min ?? 0),
    minOrderAmt: Number(quoteQty?.min ?? 0),
    qtyStep: qtyStep > 0 ? qtyStep : 0.000001,
    tickSize: tick > 0 ? tick : 0.01,
  };
}

async function fetchOrderById(
  creds: SpotCreds,
  orderId: string,
): Promise<SpotOrder | null> {
  if (!orderId) return null;
  try {
    const data = (await xtRequest(
      creds,
      "GET",
      `/v4/order/${orderId}`,
    )) as Record<string, unknown> | null;
    if (data && (data.orderId != null || data.state != null)) {
      return parseOrder(data);
    }
  } catch {
    /* none */
  }
  try {
    const data = (await xtRequest(creds, "GET", "/v4/order", {
      orderId,
    })) as Record<string, unknown> | null;
    if (data && (data.orderId != null || data.state != null)) {
      return parseOrder(data);
    }
  } catch {
    /* none */
  }
  return null;
}

export async function getOrder(
  creds: SpotCreds,
  _symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  return fetchOrderById(creds, clientOrderId);
}

async function waitForFill(
  creds: SpotCreds,
  orderId: string,
  attempts = 25,
  delayMs = 400,
): Promise<SpotOrder> {
  for (let i = 0; i < attempts; i++) {
    const order = await fetchOrderById(creds, orderId);
    if (order) {
      if (
        order.status === "Filled" ||
        order.status === "Cancelled" ||
        order.status === "Rejected" ||
        order.status === "PartiallyFilledCanceled"
      ) {
        return order;
      }
      if (order.filledQty > 0 && order.status === "PartiallyFilled" && i > 10) {
        return { ...order, status: "Filled" };
      }
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  const last = await fetchOrderById(creds, orderId);
  if (last) return last;
  throw new SpotApiError(`order timeout: ${orderId}`);
}

function clientOid(preferred?: string): string {
  const raw = (preferred ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  if (raw.length >= 8) return raw;
  return `xt${randomBytes(8).toString("hex")}`;
}

export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const sym = toXtSpotSymbol(params.symbol);
  const quoteQty = Number(params.quoteUsdt.toFixed(2));
  if (!(quoteQty > 0)) throw new SpotApiError("xt: quoteUsdt must be > 0");
  const clientOrderId = clientOid(params.clientOrderId);
  const data = (await xtRequest(creds, "POST", "/v4/order", {}, {
    symbol: sym,
    side: "BUY",
    type: "MARKET",
    bizType: "SPOT",
    timeInForce: "IOC",
    quoteQty: String(quoteQty),
    clientOrderId,
  })) as { orderId?: string | number } | null;
  const orderId = String(data?.orderId ?? "");
  if (!orderId) throw new SpotApiError("xt: place order missing orderId");
  return waitForFill(creds, orderId);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const sym = toXtSpotSymbol(params.symbol);
  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }
  const clientOrderId = clientOid(params.clientOrderId);
  const data = (await xtRequest(creds, "POST", "/v4/order", {}, {
    symbol: sym,
    side: "SELL",
    type: "MARKET",
    bizType: "SPOT",
    timeInForce: "IOC",
    quantity: String(qty),
    clientOrderId,
  })) as { orderId?: string | number } | null;
  const orderId = String(data?.orderId ?? "");
  if (!orderId) throw new SpotApiError("xt: place order missing orderId");
  return waitForFill(creds, orderId);
}
