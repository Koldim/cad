import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { toBlofinSymbol } from "@cad/shared";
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

const BASE = "https://openapi.blofin.com";

/** CAD `BTC/USDT` → BloFin `BTC-USDT` */
export function toBlofinSpotSymbol(symbol: string): string {
  return toBlofinSymbol(symbol);
}

function requirePassphrase(creds: SpotCreds): string {
  const p = creds.passphrase?.trim();
  if (!p) {
    throw new SpotApiError("blofin: passphrase обязателен (Admin → ключи)");
  }
  return p;
}

/**
 * ACCESS-SIGN = Base64(utf8(hex(HMAC-SHA256(prehash, secret))))
 * prehash = path + METHOD + timestamp + nonce + body
 */
function sign(
  secret: string,
  pathWithQuery: string,
  method: string,
  timestamp: string,
  nonce: string,
  body: string,
): string {
  const prehash = `${pathWithQuery}${method}${timestamp}${nonce}${body}`;
  const hex = createHmac("sha256", secret).update(prehash).digest("hex");
  return Buffer.from(hex, "utf8").toString("base64");
}

function codeOk(code: unknown): boolean {
  return code === "0" || code === 0;
}

async function blofinRequest(
  creds: SpotCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const passphrase = requirePassphrase(creds);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  // Keep query encoding identical to wallet/blofin (spaces in paths → 152409).
  const qs = Object.keys(query)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
    .join("&");
  const requestPath = qs ? `${path}?${qs}` : path;
  const bodyStr = body ? JSON.stringify(body) : "";
  const signature = sign(
    creds.apiSecret,
    requestPath,
    method,
    timestamp,
    nonce,
    bodyStr,
  );
  const res = await fetch(`${BASE}${requestPath}`, {
    method,
    headers: {
      "ACCESS-KEY": creds.apiKey,
      "ACCESS-SIGN": signature,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-NONCE": nonce,
      "ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr || undefined : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: { code?: string | number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`blofin HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || !codeOk(json.code)) {
    throw new SpotApiError(
      `blofin ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      String(json.code ?? res.status),
    );
  }
  return json.data;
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
  const u = String(raw).toLowerCase();
  if (u === "filled") return "Filled";
  if (u === "canceled" || u === "cancelled") return "Cancelled";
  if (u === "live") return "New";
  if (u === "partially_filled") return "PartiallyFilled";
  if (u === "order_failed") return "Rejected";
  return "unknown";
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.filledSize ?? row.fillSize ?? 0);
  const avgPrice = Number(row.averagePrice ?? row.avgPrice ?? 0);
  const quote =
    filledQty > 0 && avgPrice > 0
      ? filledQty * avgPrice
      : Number(row.filledAmount ?? 0);
  const fee = Number(row.fee ?? 0);
  const sideRaw = String(row.side ?? "buy").toLowerCase();
  const side: SpotOrderSide = sideRaw === "sell" ? "Sell" : "Buy";
  return {
    orderId: String(row.orderId ?? ""),
    clientOrderId: String(row.clientOrderId ?? row.orderId ?? ""),
    symbol: String(row.instId ?? ""),
    side,
    status: mapStatus(String(row.state ?? "")),
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : 0,
    cumExecValue: Number.isFinite(quote) ? quote : 0,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    rawStatus: String(row.state ?? ""),
  };
}

type InstrRow = {
  instId?: string;
  baseCurrency?: string;
  quoteCurrency?: string;
  minSize?: string;
  lotSize?: string;
  tickSize?: string;
  state?: string;
};

let instrCache: { at: number; rows: InstrRow[] } | null = null;

async function loadInstruments(): Promise<InstrRow[]> {
  if (instrCache && Date.now() - instrCache.at < 60_000) {
    return instrCache.rows;
  }
  const res = await fetch(
    `${BASE}/api/v1/spot/market/instruments?instType=SPOT`,
    { signal: AbortSignal.timeout(15_000) },
  );
  const json = (await res.json()) as {
    code?: string | number;
    data?: InstrRow[];
  };
  if (!res.ok || !codeOk(json.code)) {
    throw new SpotApiError("blofin: /spot/market/instruments failed");
  }
  const rows = json.data ?? [];
  instrCache = { at: Date.now(), rows };
  return rows;
}

export async function getInstrument(
  _creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  const instId = toBlofinSpotSymbol(symbol);
  const rows = await loadInstruments();
  const row = rows.find(
    (r) => String(r.instId ?? "").toUpperCase() === instId,
  );
  if (!row) throw new SpotApiError(`instrument not found: ${instId}`);
  const lotSz = Number(row.lotSize ?? 0.000001);
  const tickSz = Number(row.tickSize ?? 0.01);
  return {
    symbol: instId,
    baseCoin: String(row.baseCurrency ?? "").toUpperCase(),
    quoteCoin: String(row.quoteCurrency ?? "USDT").toUpperCase(),
    minOrderQty: Number(row.minSize ?? 0),
    minOrderAmt: 0,
    qtyStep: lotSz > 0 ? lotSz : 0.000001,
    tickSize: tickSz > 0 ? tickSz : 0.01,
  };
}

/** Mid from public spot books — used to convert quote USDT → base for market buy. */
async function fetchMid(instId: string): Promise<number> {
  const url =
    `${BASE}/api/v1/spot/market/books?instId=${encodeURIComponent(instId)}` +
    `&instType=SPOT&size=5`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  const json = (await res.json()) as {
    code?: string | number;
    data?: Array<{
      bids?: Array<[string, string]>;
      asks?: Array<[string, string]>;
    }>;
  };
  if (!res.ok || !codeOk(json.code)) {
    throw new SpotApiError(`blofin: books failed for ${instId}`);
  }
  const row = json.data?.[0];
  const bid = Number(row?.bids?.[0]?.[0] ?? 0);
  const ask = Number(row?.asks?.[0]?.[0] ?? 0);
  if (!(bid > 0 && ask > 0)) {
    throw new SpotApiError(`blofin: empty book for ${instId}`);
  }
  return (bid + ask) / 2;
}

async function fetchOrderById(
  creds: SpotCreds,
  orderId: string,
  clientOrderId?: string,
): Promise<SpotOrder | null> {
  if (!orderId && !clientOrderId) return null;
  try {
    const q: Record<string, string> = {};
    if (orderId) q.orderId = orderId;
    if (clientOrderId) q.clientOrderId = clientOrderId;
    const data = (await blofinRequest(
      creds,
      "GET",
      "/api/v1/spot/trade/order-detail",
      q,
    )) as Record<string, unknown> | Array<Record<string, unknown>> | null;
    const row = Array.isArray(data) ? data[0] : data;
    if (row && (row.orderId != null || row.state != null)) {
      return parseOrder(row);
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
  return fetchOrderById(creds, "", clientOrderId);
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
  const raw = (preferred ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
  if (raw.length >= 8) return raw;
  return `bf${randomBytes(8).toString("hex")}`;
}

/**
 * Market buy: BloFin spot size is base qty (no reliable quote-size market buy),
 * so convert quoteUsdt → base via mid * 0.998 slip buffer.
 */
export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const instId = toBlofinSpotSymbol(params.symbol);
  const quoteQty = Number(params.quoteUsdt.toFixed(2));
  if (!(quoteQty > 0)) throw new SpotApiError("blofin: quoteUsdt must be > 0");
  const instrument = await getInstrument(creds, params.symbol);
  const mid = await fetchMid(instId);
  const rawBase = (quoteQty / mid) * 0.998;
  const qty = floorToStep(rawBase, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }
  const clientOrderId = clientOid(params.clientOrderId);
  const data = (await blofinRequest(
    creds,
    "POST",
    "/api/v1/spot/trade/order",
    {},
    {
      instId,
      side: "buy",
      orderType: "market",
      size: String(qty),
      clientOrderId,
    },
  )) as
    | { orderId?: string | number }
    | Array<{ orderId?: string | number }>
    | null;
  const row = Array.isArray(data) ? data[0] : data;
  const orderId = String(row?.orderId ?? "");
  if (!orderId) throw new SpotApiError("blofin: place order missing orderId");
  return waitForFill(creds, orderId);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const instId = toBlofinSpotSymbol(params.symbol);
  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }
  const clientOrderId = clientOid(params.clientOrderId);
  const data = (await blofinRequest(
    creds,
    "POST",
    "/api/v1/spot/trade/order",
    {},
    {
      instId,
      side: "sell",
      orderType: "market",
      size: String(qty),
      clientOrderId,
    },
  )) as
    | { orderId?: string | number }
    | Array<{ orderId?: string | number }>
    | null;
  const row = Array.isArray(data) ? data[0] : data;
  const orderId = String(row?.orderId ?? "");
  if (!orderId) throw new SpotApiError("blofin: place order missing orderId");
  return waitForFill(creds, orderId);
}
