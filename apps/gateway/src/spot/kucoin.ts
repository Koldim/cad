import { createHmac } from "node:crypto";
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

const BASE = "https://api.kucoin.com";

/** CAD `BTC/USDT` → KuCoin `BTC-USDT` */
export function toKucoinSymbol(symbol: string): string {
  const [base, quote] = symbol.replace("_", "/").split("/");
  if (base && quote) return `${base}-${quote}`.toUpperCase();
  const s = symbol.replace("/", "").toUpperCase();
  if (s.endsWith("USDT")) return `${s.slice(0, -4)}-USDT`;
  return s;
}

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

function requirePassphrase(creds: SpotCreds): string {
  const p = creds.passphrase?.trim();
  if (!p) {
    throw new SpotApiError("kucoin: passphrase обязателен (Admin → ключи)");
  }
  return p;
}

function signedPassphrase(creds: SpotCreds): string {
  return hmacSha256Base64(creds.apiSecret, requirePassphrase(creds));
}

function floorToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  const n = Math.floor(value / step + 1e-12) * step;
  const decimals = String(step).includes(".")
    ? String(step).split(".")[1]!.length
    : 0;
  return Number(n.toFixed(decimals));
}

function clampClientOid(id: string): string {
  return id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40);
}

async function kucoinRequest(
  creds: SpotCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const ts = Date.now().toString();
  const qs = Object.keys(query)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const requestPath = qs ? `${path}?${qs}` : path;
  const bodyStr = body ? JSON.stringify(body) : "";
  const prehash = `${ts}${method}${requestPath}${bodyStr}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const res = await fetch(`${BASE}${requestPath}`, {
    method,
    headers: {
      "KC-API-KEY": creds.apiKey,
      "KC-API-SIGN": sign,
      "KC-API-TIMESTAMP": ts,
      "KC-API-PASSPHRASE": signedPassphrase(creds),
      "KC-API-KEY-VERSION": "2",
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: { code?: string; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`kucoin HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (json.code != null && json.code !== "200000")) {
    throw new SpotApiError(
      `kucoin ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      json.code,
    );
  }
  return json.data;
}

function mapStatus(raw: string): SpotOrderStatus {
  const u = raw.toLowerCase();
  if (u === "done" || u === "filled") return "Filled";
  if (u === "canceled" || u === "cancelled") return "Cancelled";
  if (u === "active" || u === "open") return "New";
  if (u === "partial" || u === "partially_filled") return "PartiallyFilled";
  if (u === "match") return "PartiallyFilled";
  return "unknown";
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.dealSize ?? row.size ?? 0);
  const dealFunds = Number(row.dealFunds ?? 0);
  const avgPrice =
    filledQty > 0 && dealFunds > 0
      ? dealFunds / filledQty
      : Number(row.price ?? 0);
  const fee = Number(row.fee ?? 0);
  const sideRaw = String(row.side ?? "buy").toLowerCase();
  return {
    orderId: String(row.id ?? row.orderId ?? ""),
    clientOrderId: String(row.clientOid ?? ""),
    symbol: String(row.symbol ?? ""),
    side: (sideRaw === "sell" ? "Sell" : "Buy") as SpotOrderSide,
    status: mapStatus(String(row.isActive === false ? "done" : row.status ?? "")),
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : 0,
    cumExecValue: Number.isFinite(dealFunds) ? dealFunds : 0,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    rawStatus: String(row.status ?? row.isActive ?? ""),
  };
}

export async function getInstrument(
  creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  const sym = toKucoinSymbol(symbol);
  const data = (await kucoinRequest(creds, "GET", "/api/v2/symbols")) as Array<{
    symbol?: string;
    baseCurrency?: string;
    quoteCurrency?: string;
    baseMinSize?: string;
    baseIncrement?: string;
    priceIncrement?: string;
    quoteMinSize?: string;
  }>;
  const row = (data ?? []).find(
    (r) => (r.symbol ?? "").toUpperCase() === sym,
  );
  if (!row) throw new SpotApiError(`instrument not found: ${sym}`);
  const qtyStep = Number(row.baseIncrement ?? 0.000001);
  const tick = Number(row.priceIncrement ?? 0.01);
  return {
    symbol: sym,
    baseCoin: String(row.baseCurrency ?? ""),
    quoteCoin: String(row.quoteCurrency ?? "USDT"),
    minOrderQty: Number(row.baseMinSize ?? 0),
    minOrderAmt: Number(row.quoteMinSize ?? 0),
    qtyStep: qtyStep > 0 ? qtyStep : 0.000001,
    tickSize: tick > 0 ? tick : 0.01,
  };
}

async function fetchOrderByClientId(
  creds: SpotCreds,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  try {
    const data = (await kucoinRequest(
      creds,
      "GET",
      `/api/v1/order/client-order/${encodeURIComponent(clampClientOid(clientOrderId))}`,
    )) as Record<string, unknown>;
    if (data && (data.id || data.clientOid)) return parseOrder(data);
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
  return fetchOrderByClientId(creds, clientOrderId);
}

async function waitForFill(
  creds: SpotCreds,
  clientOrderId: string,
  attempts = 20,
  delayMs = 400,
): Promise<SpotOrder> {
  for (let i = 0; i < attempts; i++) {
    const order = await fetchOrderByClientId(creds, clientOrderId);
    if (order) {
      // KuCoin: isActive=false → done (mapStatus may still say unknown).
      if (String(order.rawStatus) === "false") {
        return { ...order, status: "Filled" };
      }
      if (
        order.status === "Filled" ||
        order.status === "Cancelled" ||
        order.status === "Rejected" ||
        order.status === "PartiallyFilledCanceled"
      ) {
        return order;
      }
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  const last = await fetchOrderByClientId(creds, clientOrderId);
  if (last) {
    if (String(last.rawStatus) === "false") {
      return { ...last, status: "Filled" };
    }
    return last;
  }
  throw new SpotApiError(`order timeout: ${clientOrderId}`);
}

export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const sym = toKucoinSymbol(params.symbol);
  const clientOid = clampClientOid(params.clientOrderId);
  const existing = await fetchOrderByClientId(creds, clientOid);
  if (existing) {
    if (existing.status === "Filled" || String(existing.rawStatus) === "false") {
      return { ...existing, status: "Filled" };
    }
    return waitForFill(creds, clientOid);
  }

  const funds = Number(params.quoteUsdt.toFixed(2));
  try {
    await kucoinRequest(creds, "POST", "/api/v1/orders", {}, {
      clientOid,
      side: "buy",
      symbol: sym,
      type: "market",
      funds: String(funds),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clientOid|400100/i.test(msg)) {
      return waitForFill(creds, clientOid);
    }
    throw err;
  }
  return waitForFill(creds, clientOid);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const sym = toKucoinSymbol(params.symbol);
  const clientOid = clampClientOid(params.clientOrderId);
  const existing = await fetchOrderByClientId(creds, clientOid);
  if (existing) {
    if (existing.status === "Filled" || String(existing.rawStatus) === "false") {
      return { ...existing, status: "Filled" };
    }
    return waitForFill(creds, clientOid);
  }

  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }

  try {
    await kucoinRequest(creds, "POST", "/api/v1/orders", {}, {
      clientOid,
      side: "sell",
      symbol: sym,
      type: "market",
      size: String(qty),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clientOid|400100/i.test(msg)) {
      return waitForFill(creds, clientOid);
    }
    throw err;
  }
  return waitForFill(creds, clientOid);
}
