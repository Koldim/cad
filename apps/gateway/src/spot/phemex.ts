import { createHmac, randomBytes } from "node:crypto";
import { toPhemexSymbol } from "@cad/shared";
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

const BASE = "https://api.phemex.com";

/** CAD `BTC/USDT` → Phemex `sBTCUSDT` */
export function toPhemexSpotSymbol(symbol: string): string {
  return toPhemexSymbol(symbol);
}

/** API secret from UI is base64url; HMAC key is the decoded bytes. */
function decodeApiSecret(secret: string): Buffer {
  const raw = secret.trim();
  try {
    const buf = Buffer.from(raw, "base64url");
    if (buf.length >= 16) return buf;
  } catch {
    /* fall through */
  }
  try {
    const buf = Buffer.from(raw, "base64");
    if (buf.length >= 16) return buf;
  } catch {
    /* fall through */
  }
  return Buffer.from(raw, "utf8");
}

function sign(
  secret: string,
  path: string,
  query: string,
  expiry: string,
  body: string,
): string {
  const payload = `${path}${query}${expiry}${body}`;
  return createHmac("sha256", decodeApiSecret(secret))
    .update(payload)
    .digest("hex");
}

async function phemexRequest(
  creds: SpotCreds,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const qs = Object.keys(query)
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const bodyStr = body ? JSON.stringify(body) : "";
  const expiry = String(Math.floor(Date.now() / 1000) + 60);
  const signature = sign(creds.apiSecret, path, qs, expiry, bodyStr);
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
      "x-phemex-access-token": creds.apiKey,
      "x-phemex-request-expiry": expiry,
      "x-phemex-request-signature": signature,
      "Content-Type": "application/json",
    },
    body: method === "GET" || method === "DELETE" ? undefined : bodyStr || undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: { code?: number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`phemex HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new SpotApiError(
      `phemex ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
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

function toEv(amount: number, valueScale: number): number {
  return Math.round(amount * 10 ** valueScale);
}

function fromEv(ev: number, valueScale: number): number {
  return Number(ev) / 10 ** valueScale;
}

function fromEp(ep: number, priceScale: number): number {
  return Number(ep) / 10 ** priceScale;
}

function mapStatus(raw: string): SpotOrderStatus {
  const u = String(raw);
  if (u === "Filled") return "Filled";
  if (u === "Canceled" || u === "Cancelled") return "Cancelled";
  if (u === "Rejected") return "Rejected";
  if (u === "PartiallyFilled") return "PartiallyFilled";
  if (u === "New" || u === "Created" || u === "Initiated") return "New";
  return "unknown";
}

type ProductRow = {
  symbol?: string;
  type?: string;
  status?: string;
  baseCurrency?: string;
  quoteCurrency?: string;
  priceScale?: number;
  baseQtyPrecision?: number;
  quoteQtyPrecision?: number;
  baseTickSize?: string;
  quoteTickSize?: string;
  minOrderValue?: string;
  minOrderValueEv?: number;
  defaultTakerFee?: string;
};

type CurrencyRow = {
  currency?: string;
  valueScale?: number;
};

let productCache: {
  at: number;
  products: ProductRow[];
  valueScale: Map<string, number>;
} | null = null;

async function loadProducts(): Promise<{
  products: ProductRow[];
  valueScale: Map<string, number>;
}> {
  if (productCache && Date.now() - productCache.at < 60_000) {
    return productCache;
  }
  const res = await fetch(`${BASE}/public/products`, {
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as {
    code?: number;
    data?: { products?: ProductRow[]; currencies?: CurrencyRow[] };
  };
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new SpotApiError("phemex: /public/products failed");
  }
  const valueScale = new Map<string, number>();
  for (const c of json.data?.currencies ?? []) {
    const cur = String(c.currency ?? "").toUpperCase();
    if (cur) valueScale.set(cur, Number(c.valueScale ?? 8));
  }
  const products = (json.data?.products ?? []).filter(
    (p) => p.type === "Spot" && p.status === "Listed",
  );
  productCache = { at: Date.now(), products, valueScale };
  return productCache;
}

export async function getInstrument(
  _creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  const sym = toPhemexSpotSymbol(symbol);
  const { products, valueScale } = await loadProducts();
  const row = products.find(
    (r) => String(r.symbol ?? "").toUpperCase() === sym.toUpperCase(),
  );
  if (!row) throw new SpotApiError(`instrument not found: ${sym}`);
  const base = String(row.baseCurrency ?? "").toUpperCase();
  const quote = String(row.quoteCurrency ?? "USDT").toUpperCase();
  const basePrec = Number(row.baseQtyPrecision ?? 6);
  const quotePrec = Number(row.quoteQtyPrecision ?? 2);
  const qtyStep = basePrec >= 0 ? Number(`1e-${basePrec}`) : 0.000001;
  const tickFromQuote = Number(
    String(row.quoteTickSize ?? "").replace(/[^\d.]/g, ""),
  );
  const tick =
    (Number.isFinite(tickFromQuote) && tickFromQuote > 0
      ? tickFromQuote
      : null) ?? (quotePrec >= 0 ? Number(`1e-${quotePrec}`) : 0.01);
  const minAmt =
    row.minOrderValue != null
      ? Number(String(row.minOrderValue).replace(/[^\d.]/g, ""))
      : fromEv(Number(row.minOrderValueEv ?? 0), valueScale.get(quote) ?? 8);
  return {
    symbol: sym,
    baseCoin: base,
    quoteCoin: quote,
    minOrderQty: 0,
    minOrderAmt: Number.isFinite(minAmt) ? minAmt : 0,
    qtyStep: qtyStep > 0 ? qtyStep : 0.000001,
    tickSize: tick > 0 ? tick : 0.01,
  };
}

function parseOrder(
  row: Record<string, unknown>,
  priceScale: number,
  baseScale: number,
  quoteScale: number,
): SpotOrder {
  const filledQty = fromEv(
    Number(row.cumBaseQtyEv ?? row.cumBaseAmountEv ?? 0),
    baseScale,
  );
  const cumQuote = fromEv(
    Number(row.cumQuoteQtyEv ?? row.cumQuoteAmountEv ?? 0),
    quoteScale,
  );
  const avgPrice = (() => {
    const ep = Number(row.avgPriceEp ?? 0);
    if (ep > 0) return fromEp(ep, priceScale);
    if (filledQty > 0 && cumQuote > 0) return cumQuote / filledQty;
    return 0;
  })();
  const feeEv = Number(row.cumFeeEv ?? 0);
  const feeCcy = String(row.feeCurrency ?? "USDT").toUpperCase();
  const feeScale = feeCcy === "USDT" ? quoteScale : baseScale;
  const fee = fromEv(feeEv, feeScale);
  const sideRaw = String(row.side ?? "");
  const side: SpotOrderSide = sideRaw === "Sell" ? "Sell" : "Buy";
  return {
    orderId: String(row.orderID ?? ""),
    clientOrderId: String(row.clOrdID ?? row.orderID ?? ""),
    symbol: String(row.symbol ?? "").toUpperCase(),
    side,
    status: mapStatus(String(row.ordStatus ?? "")),
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : 0,
    cumExecValue: Number.isFinite(cumQuote) ? cumQuote : 0,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    rawStatus: String(row.ordStatus ?? ""),
  };
}

async function scalesForSymbol(sym: string): Promise<{
  priceScale: number;
  baseScale: number;
  quoteScale: number;
  base: string;
  quote: string;
}> {
  const { products, valueScale } = await loadProducts();
  const row = products.find(
    (r) => String(r.symbol ?? "").toUpperCase() === sym.toUpperCase(),
  );
  const base = String(row?.baseCurrency ?? "BTC").toUpperCase();
  const quote = String(row?.quoteCurrency ?? "USDT").toUpperCase();
  return {
    priceScale: Number(row?.priceScale ?? 8),
    baseScale: valueScale.get(base) ?? 8,
    quoteScale: valueScale.get(quote) ?? 8,
    base,
    quote,
  };
}

async function fetchOrderById(
  creds: SpotCreds,
  symbol: string,
  orderId: string,
  clOrdID?: string,
): Promise<SpotOrder | null> {
  if (!orderId && !clOrdID) return null;
  const sym = toPhemexSpotSymbol(symbol);
  const scales = await scalesForSymbol(sym);
  try {
    const q: Record<string, string> = { symbol: sym };
    if (orderId) q.orderID = orderId;
    else if (clOrdID) q.clOrdID = clOrdID;
    const data = (await phemexRequest(
      creds,
      "GET",
      "/spot/orders/active",
      q,
    )) as Record<string, unknown> | null;
    if (data && (data.orderID != null || data.ordStatus != null)) {
      return parseOrder(data, scales.priceScale, scales.baseScale, scales.quoteScale);
    }
  } catch {
    /* try history */
  }
  try {
    const q: Record<string, string> = { symbol: sym };
    if (orderId) q.orderID = orderId;
    if (clOrdID) q.clOrdID = clOrdID;
    const data = (await phemexRequest(
      creds,
      "GET",
      "/api-data/spots/orders/by-order-id",
      q,
    )) as Record<string, unknown> | Array<Record<string, unknown>> | null;
    const row = Array.isArray(data) ? data[0] : data;
    if (row && (row.orderID != null || row.ordStatus != null)) {
      return parseOrder(row, scales.priceScale, scales.baseScale, scales.quoteScale);
    }
  } catch {
    /* none */
  }
  return null;
}

export async function getOrder(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  // May be exchange orderID or clOrdID
  const byId = await fetchOrderById(creds, symbol, clientOrderId);
  if (byId) return byId;
  return fetchOrderById(creds, symbol, "", clientOrderId);
}

async function waitForFill(
  creds: SpotCreds,
  symbol: string,
  orderId: string,
  attempts = 25,
  delayMs = 400,
): Promise<SpotOrder> {
  for (let i = 0; i < attempts; i++) {
    const order = await fetchOrderById(creds, symbol, orderId);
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
  const last = await fetchOrderById(creds, symbol, orderId);
  if (last) return last;
  throw new SpotApiError(`order timeout: ${orderId}`);
}

function clientOid(preferred?: string): string {
  const raw = (preferred ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 36);
  if (raw.length >= 8) return raw;
  return `ph${randomBytes(8).toString("hex")}`;
}

export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const sym = toPhemexSpotSymbol(params.symbol);
  const scales = await scalesForSymbol(sym);
  const quoteEv = toEv(Number(params.quoteUsdt), scales.quoteScale);
  if (!(quoteEv > 0)) throw new SpotApiError("phemex: quoteUsdt must be > 0");
  const clOrdID = clientOid(params.clientOrderId);
  const data = (await phemexRequest(creds, "POST", "/spot/orders", {}, {
    symbol: sym,
    clOrdID,
    side: "Buy",
    qtyType: "ByQuote",
    quoteQtyEv: quoteEv,
    baseQtyEv: 0,
    priceEp: 0,
    ordType: "Market",
    timeInForce: "ImmediateOrCancel",
  })) as { orderID?: string } | null;
  const orderId = String(data?.orderID ?? "");
  if (!orderId) throw new SpotApiError("phemex: place order missing orderID");
  return waitForFill(creds, params.symbol, orderId);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const sym = toPhemexSpotSymbol(params.symbol);
  const instrument = await getInstrument(creds, params.symbol);
  const scales = await scalesForSymbol(sym);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }
  const baseEv = toEv(qty, scales.baseScale);
  if (!(baseEv > 0)) throw new SpotApiError("phemex: baseQty must be > 0");
  const clOrdID = clientOid(params.clientOrderId);
  const data = (await phemexRequest(creds, "POST", "/spot/orders", {}, {
    symbol: sym,
    clOrdID,
    side: "Sell",
    qtyType: "ByBase",
    quoteQtyEv: 0,
    baseQtyEv: baseEv,
    priceEp: 0,
    ordType: "Market",
    timeInForce: "ImmediateOrCancel",
  })) as { orderID?: string } | null;
  const orderId = String(data?.orderID ?? "");
  if (!orderId) throw new SpotApiError("phemex: place order missing orderID");
  return waitForFill(creds, params.symbol, orderId);
}
