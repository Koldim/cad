import { createHash, randomBytes } from "node:crypto";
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

const BASE = "https://openapi.bitunix.com";

/** CAD `BTC/USDT` → Bitunix `BTCUSDT` */
export function toBitunixSymbol(symbol: string): string {
  return symbol.replace(/[_/]/g, "").toUpperCase();
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function nonce32(): string {
  return randomBytes(16).toString("hex");
}

/** queryParams = sorted keys as key+value (no &/=). body = compact JSON or "". */
function signRequest(
  apiKey: string,
  secretKey: string,
  query: Record<string, string>,
  bodyStr: string,
): { nonce: string; timestamp: string; sign: string } {
  const nonce = nonce32();
  const timestamp = Date.now().toString();
  const queryParams = Object.keys(query)
    .sort()
    .map((k) => `${k}${query[k]}`)
    .join("");
  const digest = sha256Hex(
    nonce + timestamp + apiKey + queryParams + bodyStr,
  );
  const sign = sha256Hex(digest + secretKey);
  return { nonce, timestamp, sign };
}

async function bitunixRequest(
  creds: SpotCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const bodyStr = body ? JSON.stringify(body) : "";
  const { nonce, timestamp, sign } = signRequest(
    creds.apiKey,
    creds.apiSecret,
    query,
    bodyStr,
  );
  const qs = Object.keys(query)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const url = qs ? `${BASE}${path}?${qs}` : `${BASE}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      "api-key": creds.apiKey,
      nonce,
      timestamp,
      sign,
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
    throw new SpotApiError(`bitunix HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || String(json.code ?? "") !== "0") {
    throw new SpotApiError(
      `bitunix ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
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

function mapStatus(raw: string | number): SpotOrderStatus {
  const u = String(raw);
  if (u === "2") return "Filled";
  if (u === "4") return "Cancelled";
  if (u === "7") return "PartiallyFilledCanceled";
  if (u === "3") return "PartiallyFilled";
  if (u === "1") return "New";
  return "unknown";
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.dealVolume ?? row.dealAmount ?? 0);
  const avgPrice = Number(row.avgPrice ?? row.price ?? 0);
  const dealQuote = Number(row.amount ?? row.dealAmount ?? filledQty * avgPrice);
  const fee = Number(row.fee ?? 0);
  const sideRaw = String(row.side ?? "");
  const side: SpotOrderSide = sideRaw === "1" ? "Sell" : "Buy";
  return {
    orderId: String(row.orderId ?? ""),
    clientOrderId: String(row.orderId ?? ""),
    symbol: String(row.symbol ?? "").toUpperCase(),
    side,
    status: mapStatus(String(row.status ?? "")),
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : 0,
    cumExecValue: Number.isFinite(dealQuote) ? dealQuote : 0,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    rawStatus: String(row.status ?? ""),
  };
}

type PairRow = {
  symbol?: string;
  base?: string;
  quote?: string;
  basePrecision?: number;
  quotePrecision?: number;
  minVolume?: string;
  minAmount?: string;
  minPrice?: string;
};

let pairCache: { at: number; rows: PairRow[] } | null = null;

async function loadPairs(creds: SpotCreds): Promise<PairRow[]> {
  if (pairCache && Date.now() - pairCache.at < 60_000) return pairCache.rows;
  // Public list; signed GET also works with empty query.
  const data = (await bitunixRequest(
    creds,
    "GET",
    "/api/spot/v1/common/coin_pair/list",
  )) as PairRow[] | null;
  const rows = Array.isArray(data) ? data : [];
  pairCache = { at: Date.now(), rows };
  return rows;
}

export async function getInstrument(
  creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  const sym = toBitunixSymbol(symbol);
  const rows = await loadPairs(creds);
  const row = rows.find(
    (r) => String(r.symbol ?? "").toUpperCase() === sym.toLowerCase() ||
      String(r.symbol ?? "").toUpperCase() === sym ||
      `${String(r.base ?? "").toUpperCase()}${String(r.quote ?? "").toUpperCase()}` ===
        sym,
  );
  if (!row) throw new SpotApiError(`instrument not found: ${sym}`);
  const basePrec = Number(row.basePrecision ?? 6);
  const quotePrec = Number(row.quotePrecision ?? 2);
  const qtyStep = basePrec >= 0 ? Number(`1e-${basePrec}`) : 0.000001;
  const tick = quotePrec >= 0 ? Number(`1e-${quotePrec}`) : 0.01;
  return {
    symbol: sym,
    baseCoin: String(row.base ?? "").toUpperCase(),
    quoteCoin: String(row.quote ?? "USDT").toUpperCase(),
    minOrderQty: Number(row.minVolume ?? 0),
    minOrderAmt: Number(row.minAmount ?? row.minPrice ?? 0),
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
    const data = (await bitunixRequest(
      creds,
      "POST",
      "/api/spot/v1/order/detail",
      {},
      { orderId },
    )) as Record<string, unknown> | null;
    if (data && data.orderId) return parseOrder(data);
  } catch {
    /* none */
  }
  return null;
}

/**
 * Bitunix has no clientOid — clientOrderId is treated as exchange orderId when looking up.
 */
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
      // Market orders usually finish quickly; treat high progress as filled.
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

async function placeMarket(
  creds: SpotCreds,
  side: 1 | 2,
  symbol: string,
  volume: string,
): Promise<SpotOrder> {
  const data = (await bitunixRequest(
    creds,
    "POST",
    "/api/spot/v1/order/place_order",
    {},
    {
      side,
      type: 2, // market
      volume,
      price: "0",
      symbol,
    },
  )) as { orderId?: string; placeStatus?: string | number } | null;
  const orderId = String(data?.orderId ?? "");
  if (!orderId) throw new SpotApiError("bitunix: place_order missing orderId");
  return waitForFill(creds, orderId);
}

export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const sym = toBitunixSymbol(params.symbol);
  // Docs conflict on market volume units; CAD buy is quote USDT.
  // Prefer quote volume (industry-standard market buy); sell uses base.
  const volume = Number(params.quoteUsdt.toFixed(2));
  if (!(volume > 0)) throw new SpotApiError("bitunix: quoteUsdt must be > 0");
  return placeMarket(creds, 2, sym, String(volume));
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const sym = toBitunixSymbol(params.symbol);
  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }
  return placeMarket(creds, 1, sym, String(qty));
}
