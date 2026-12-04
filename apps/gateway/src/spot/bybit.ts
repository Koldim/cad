import { createHmac } from "node:crypto";
import type {
  PlaceIocBuyParams,
  PlaceIocSellParams,
  PlaceMarketBuyParams,
  PlaceMarketSellParams,
  SpotCreds,
  SpotInstrument,
  SpotOrder,
  SpotOrderSide,
  SpotOrderStatus,
} from "./types.js";
import { SpotApiError } from "./types.js";
import { cachedInstrument } from "./instrumentCache.js";
import { isFillPollDone, pollOrderFill } from "./fillPoll.js";

const BASE = "https://api.bybit.com";
const RECV = "5000";

function hmacSha256(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

/** CAD `BTC/USDT` → Bybit `BTCUSDT` */
export function toBybitSymbol(symbol: string): string {
  return symbol.replace("/", "").toUpperCase();
}

function floorToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  const n = Math.floor(value / step + 1e-12) * step;
  const decimals = String(step).includes(".")
    ? String(step).split(".")[1]!.length
    : 0;
  return Number(n.toFixed(decimals));
}

function roundToTick(value: number, tick: number): number {
  if (!(tick > 0)) return value;
  const n = Math.round(value / tick) * tick;
  const decimals = String(tick).includes(".")
    ? String(tick).split(".")[1]!.length
    : 0;
  return Number(n.toFixed(decimals));
}

function isTerminal(status: SpotOrderStatus): boolean {
  return (
    status === "Filled" ||
    status === "Cancelled" ||
    status === "Rejected" ||
    status === "PartiallyFilledCanceled"
  );
}

async function bybitRequest(
  creds: SpotCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const ts = Date.now().toString();
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const bodyStr = body ? JSON.stringify(body) : "";
  const signPayload =
    method === "GET"
      ? `${ts}${creds.apiKey}${RECV}${qs}`
      : `${ts}${creds.apiKey}${RECV}${bodyStr}`;
  const sign = hmacSha256(creds.apiSecret, signPayload);
  const url = `${BASE}${path}${qs ? `?${qs}` : ""}`;
  const res = await fetch(url, {
    method,
    headers: {
      "X-BAPI-API-KEY": creds.apiKey,
      "X-BAPI-TIMESTAMP": ts,
      "X-BAPI-RECV-WINDOW": RECV,
      "X-BAPI-SIGN": sign,
      ...(method === "POST"
        ? { "content-type": "application/json" }
        : {}),
    },
    body: method === "POST" ? bodyStr : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: {
    retCode?: number;
    retMsg?: string;
    result?: unknown;
  };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`bybit HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new SpotApiError(
      `bybit HTTP ${res.status}: ${json.retMsg ?? text.slice(0, 200)}`,
      json.retCode,
    );
  }
  if (json.retCode !== 0) {
    throw new SpotApiError(
      `bybit ${json.retCode}: ${json.retMsg ?? "error"}`,
      json.retCode,
    );
  }
  return json.result;
}

function mapStatus(raw: string): SpotOrderStatus {
  const known: SpotOrderStatus[] = [
    "New",
    "PartiallyFilled",
    "Filled",
    "Cancelled",
    "Rejected",
    "PartiallyFilledCanceled",
    "Untriggered",
    "Triggered",
    "Deactivated",
  ];
  return (known.find((k) => k === raw) ?? "unknown") as SpotOrderStatus;
}

/** Fee currency: feeCurrency or single non-zero key in cumFeeDetail (legs R2). */
function bybitFeeAsset(row: Record<string, unknown>): string | null {
  const direct = String(row.feeCurrency ?? "").trim();
  if (direct) return direct.toUpperCase();
  let detail: unknown = row.cumFeeDetail;
  if (typeof detail === "string" && detail.trim().startsWith("{")) {
    try {
      detail = JSON.parse(detail);
    } catch {
      detail = null;
    }
  }
  if (detail && typeof detail === "object") {
    const nz = Object.entries(detail as Record<string, unknown>).filter(
      ([, v]) => Number(v) > 0,
    );
    if (nz.length === 1) return nz[0]![0].toUpperCase();
  }
  return null;
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.cumExecQty ?? 0);
  const cumExecValue = Number(row.cumExecValue ?? 0);
  const avgPrice =
    Number(row.avgPrice ?? 0) ||
    (filledQty > 0 ? cumExecValue / filledQty : 0);
  const fee = Number(row.cumExecFee ?? 0);
  return {
    orderId: String(row.orderId ?? ""),
    clientOrderId: String(row.orderLinkId ?? ""),
    symbol: String(row.symbol ?? ""),
    side: (String(row.side ?? "Buy") as SpotOrderSide) || "Buy",
    status: mapStatus(String(row.orderStatus ?? "")),
    filledQty,
    avgPrice,
    cumExecValue,
    feeUsdt: Number.isFinite(fee) ? fee : 0,
    feeRaw: Number.isFinite(fee) ? fee : 0,
    feeAsset: bybitFeeAsset(row),
    rawStatus: String(row.orderStatus ?? ""),
  };
}

export async function getInstrument(
  creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  return cachedInstrument("bybit", symbol, async () => {
    const bybitSym = toBybitSymbol(symbol);
    const result = (await bybitRequest(
      creds,
      "GET",
      "/v5/market/instruments-info",
      { category: "spot", symbol: bybitSym },
    )) as {
      list?: Array<{
        symbol?: string;
        baseCoin?: string;
        quoteCoin?: string;
        lotSizeFilter?: {
          basePrecision?: string;
          quotePrecision?: string;
          minOrderQty?: string;
          minOrderAmt?: string;
          maxOrderQty?: string;
        };
        priceFilter?: { tickSize?: string };
      }>;
    };
    const row = result.list?.[0];
    if (!row) throw new SpotApiError(`instrument not found: ${bybitSym}`);
    const lot = row.lotSizeFilter ?? {};
    const qtyStep = Number(lot.basePrecision ?? "0.000001");
    return {
      symbol: bybitSym,
      baseCoin: String(row.baseCoin ?? ""),
      quoteCoin: String(row.quoteCoin ?? "USDT"),
      minOrderQty: Number(lot.minOrderQty ?? 0),
      minOrderAmt: Number(lot.minOrderAmt ?? 0),
      qtyStep: Number.isFinite(qtyStep) && qtyStep > 0 ? qtyStep : 0.000001,
      tickSize: Number(row.priceFilter?.tickSize ?? 0.01),
    };
  });
}

function orderFromPlaceResponse(data: unknown): SpotOrder | null {
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  // Create often returns only orderId/orderLinkId — not enough for Legs ack.
  if (row.orderStatus == null && row.cumExecQty == null && row.leavesQty == null) {
    return null;
  }
  const order = parseOrder(row);
  return isFillPollDone(order) ? order : null;
}

async function fetchOrderByLinkId(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  const bybitSym = toBybitSymbol(symbol);
  try {
    const result = (await bybitRequest(creds, "GET", "/v5/order/realtime", {
      category: "spot",
      symbol: bybitSym,
      orderLinkId: clientOrderId,
    })) as { list?: Array<Record<string, unknown>> };
    const row = result.list?.[0];
    if (row) return parseOrder(row);
  } catch {
    /* fall through to history */
  }
  try {
    const result = (await bybitRequest(creds, "GET", "/v5/order/history", {
      category: "spot",
      symbol: bybitSym,
      orderLinkId: clientOrderId,
      limit: "1",
    })) as { list?: Array<Record<string, unknown>> };
    const row = result.list?.[0];
    if (row) return parseOrder(row);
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
  return fetchOrderByLinkId(creds, symbol, clientOrderId);
}

async function waitForFill(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
  attempts = 25,
): Promise<SpotOrder> {
  return pollOrderFill(
    () => fetchOrderByLinkId(creds, symbol, clientOrderId),
    clientOrderId,
    attempts,
  );
}

export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const existing = await fetchOrderByLinkId(
    creds,
    params.symbol,
    params.clientOrderId,
  );
  if (existing) {
    if (
      existing.status === "Filled" ||
      existing.filledQty > 0 ||
      existing.status === "New" ||
      existing.status === "PartiallyFilled"
    ) {
      if (existing.status === "Filled") return existing;
      return waitForFill(creds, params.symbol, params.clientOrderId);
    }
  }

  const instrument = await getInstrument(creds, params.symbol);
  const quote = Number(params.quoteUsdt.toFixed(2));
  if (quote < instrument.minOrderAmt) {
    throw new SpotApiError(
      `сумма ${quote} USDT ниже минимума ${instrument.minOrderAmt}`,
    );
  }

  try {
    await bybitRequest(creds, "POST", "/v5/order/create", {}, {
      category: "spot",
      symbol: instrument.symbol,
      side: "Buy",
      orderType: "Market",
      marketUnit: "quoteCoin",
      qty: String(quote),
      orderLinkId: params.clientOrderId,
    });
  } catch (err) {
    // Duplicate orderLinkId → fetch existing
    const msg = err instanceof Error ? err.message : String(err);
    if (/110072|110092|duplicate|OrderLinkedID/i.test(msg)) {
      const again = await waitForFill(
        creds,
        params.symbol,
        params.clientOrderId,
      );
      return again;
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const existing = await fetchOrderByLinkId(
    creds,
    params.symbol,
    params.clientOrderId,
  );
  if (existing) {
    if (existing.status === "Filled") return existing;
    if (
      existing.status === "New" ||
      existing.status === "PartiallyFilled" ||
      existing.filledQty > 0
    ) {
      return waitForFill(creds, params.symbol, params.clientOrderId);
    }
  }

  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (!(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }

  try {
    await bybitRequest(creds, "POST", "/v5/order/create", {}, {
      category: "spot",
      symbol: instrument.symbol,
      side: "Sell",
      orderType: "Market",
      marketUnit: "baseCoin",
      qty: String(qty),
      orderLinkId: params.clientOrderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/110072|110092|duplicate|OrderLinkedID/i.test(msg)) {
      return waitForFill(creds, params.symbol, params.clientOrderId);
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId);
}

export async function cancelOrder(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  const instrument = await getInstrument(creds, symbol);
  const existing = await fetchOrderByLinkId(creds, symbol, clientOrderId);
  if (existing && isTerminal(existing.status)) return existing;
  try {
    await bybitRequest(creds, "POST", "/v5/order/cancel", {}, {
      category: "spot",
      symbol: instrument.symbol,
      orderLinkId: clientOrderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/110001|order not exists|not found|already/i.test(msg)) throw err;
  }
  return fetchOrderByLinkId(creds, symbol, clientOrderId);
}

export async function placeIocBuy(
  creds: SpotCreds,
  params: PlaceIocBuyParams,
): Promise<SpotOrder> {
  if (!params.assumeNew) {
    const existing = await fetchOrderByLinkId(
      creds,
      params.symbol,
      params.clientOrderId,
    );
    if (existing && isTerminal(existing.status)) return existing;
  }

  const instrument = await getInstrument(creds, params.symbol);
  const price = roundToTick(params.limitPrice, instrument.tickSize);
  if (!(price > 0)) throw new SpotApiError(`bad limitPrice ${params.limitPrice}`);
  const quote = Number(params.quoteUsdt.toFixed(2));
  const qty = floorToStep(quote / price, instrument.qtyStep);
  if (!(qty >= instrument.minOrderQty) || quote < instrument.minOrderAmt) {
    throw new SpotApiError(
      `ioc buy qty/amt too small qty=${qty} quote=${quote}`,
    );
  }

  try {
    const placed = await bybitRequest(creds, "POST", "/v5/order/create", {}, {
      category: "spot",
      symbol: instrument.symbol,
      side: "Buy",
      orderType: "Limit",
      timeInForce: "IOC",
      qty: String(qty),
      price: String(price),
      orderLinkId: params.clientOrderId,
    });
    const fromPlace = orderFromPlaceResponse(placed);
    if (fromPlace) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/110072|110092|duplicate|OrderLinkedID/i.test(msg)) {
      return waitForFill(creds, params.symbol, params.clientOrderId, 20);
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId, 20);
}

export async function placeIocSell(
  creds: SpotCreds,
  params: PlaceIocSellParams,
): Promise<SpotOrder> {
  if (!params.assumeNew) {
    const existing = await fetchOrderByLinkId(
      creds,
      params.symbol,
      params.clientOrderId,
    );
    if (existing && isTerminal(existing.status)) return existing;
  }

  const instrument = await getInstrument(creds, params.symbol);
  const price = roundToTick(params.limitPrice, instrument.tickSize);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (!(price > 0) || !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(`ioc sell bad qty/price qty=${qty} px=${price}`);
  }

  try {
    const placed = await bybitRequest(creds, "POST", "/v5/order/create", {}, {
      category: "spot",
      symbol: instrument.symbol,
      side: "Sell",
      orderType: "Limit",
      timeInForce: "IOC",
      qty: String(qty),
      price: String(price),
      orderLinkId: params.clientOrderId,
    });
    const fromPlace = orderFromPlaceResponse(placed);
    if (fromPlace) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/110072|110092|duplicate|OrderLinkedID/i.test(msg)) {
      return waitForFill(creds, params.symbol, params.clientOrderId, 20);
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId, 20);
}
