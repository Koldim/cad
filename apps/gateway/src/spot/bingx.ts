import { hmacSha256 } from "../crypto.js";
import type {
  PlaceIocBuyParams,
  PlaceIocSellParams,
  PlaceMarketBuyParams,
  PlaceMarketSellParams,
  SpotCreds,
  SpotInstrument,
  SpotOrder,
  SpotOrderStatus,
} from "./types.js";
import { SpotApiError } from "./types.js";
import { cachedInstrument } from "./instrumentCache.js";
import { isFillPollDone, pollOrderFill } from "./fillPoll.js";

const BASE = "https://open-api.bingx.com";

/** CAD `BTC/USDT` → BingX `BTC-USDT` */
function toBingxSymbol(symbol: string): string {
  return symbol.replace("/", "-").toUpperCase();
}

function floorToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  const n = Math.floor(value / step + 1e-12) * step;
  const decimals = String(step).includes(".")
    ? String(step).split(".")[1]!.length
    : 0;
  return Number(n.toFixed(Math.min(decimals, 8)));
}

function roundToTick(value: number, tick: number): number {
  if (!(tick > 0)) return value;
  const n = Math.round(value / tick) * tick;
  const decimals = String(tick).includes(".")
    ? String(tick).split(".")[1]!.length
    : 0;
  return Number(n.toFixed(Math.min(decimals, 8)));
}

function isTerminal(status: SpotOrderStatus): boolean {
  return (
    status === "Filled" ||
    status === "Cancelled" ||
    status === "Rejected" ||
    status === "PartiallyFilledCanceled"
  );
}

async function bingxRequest(
  creds: SpotCreds,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Record<string, string> = {},
): Promise<unknown> {
  const ts = Date.now().toString();
  const all: Record<string, string> = { ...params, timestamp: ts };
  const qs = Object.keys(all)
    .sort()
    .map((k) => `${k}=${all[k]!}`)
    .join("&");
  const sign = hmacSha256(creds.apiSecret, qs);
  const url = `${BASE}${path}?${qs}&signature=${sign}`;
  const res = await fetch(url, {
    method,
    headers: {
      "X-BX-APIKEY": creds.apiKey,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: { code?: number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`bingx HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new SpotApiError(
      `bingx ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      json.code,
    );
  }
  return json.data;
}

export async function getInstrument(
  creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  return cachedInstrument("bingx", symbol, async () => {
    const sym = toBingxSymbol(symbol);
    const data = (await bingxRequest(
      creds,
      "GET",
      "/openApi/spot/v1/common/symbols",
    )) as {
      symbols?: Array<{
        symbol?: string;
        minQty?: number;
        minNotional?: number;
        stepSize?: number;
        tickSize?: number;
        baseAsset?: string;
        quoteAsset?: string;
      }>;
    };
    const row = (data?.symbols ?? []).find((s) => s.symbol === sym);
    if (!row) throw new SpotApiError(`bingx instrument not found: ${sym}`);
    return {
      symbol: sym,
      baseCoin: String(row.baseAsset ?? sym.split("-")[0] ?? ""),
      quoteCoin: String(row.quoteAsset ?? "USDT"),
      minOrderQty: Number(row.minQty ?? 0),
      minOrderAmt: Number(row.minNotional ?? 0),
      qtyStep: Number(row.stepSize ?? 0.000001) || 0.000001,
      tickSize: Number(row.tickSize ?? 0.01) || 0.01,
    };
  });
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.executedQty ?? row.filledQty ?? 0);
  const quoteFilled = Number(row.cummulativeQuoteQty ?? row.cumExecValue ?? 0);
  let avgPrice = Number(row.avgPrice ?? 0);
  if (!(avgPrice > 0) && filledQty > 0 && quoteFilled > 0) {
    avgPrice = quoteFilled / filledQty;
  }
  if (!(avgPrice > 0)) avgPrice = Number(row.price ?? 0);
  const statusRaw = String(row.status ?? "");
  let status: SpotOrder["status"] = "unknown";
  if (/FILLED/i.test(statusRaw)) status = "Filled";
  else if (/CANCEL/i.test(statusRaw)) status = "Cancelled";
  else if (/NEW|PENDING|PARTIALLY/i.test(statusRaw)) status = "New";
  const feeAssetRaw = String(row.feeAsset ?? row.commissionAsset ?? "").trim();
  const feeAsset = feeAssetRaw ? feeAssetRaw.toUpperCase() : null;
  const feeRaw = Number(row.fee ?? row.commission ?? 0) || 0;
  // Legacy feeUsdt (guided rail): counts only USDT/USD fees, default USDT when absent.
  const feeUsdt =
    (feeAsset ?? "USDT") === "USDT" || feeAsset === "USD" ? feeRaw : 0;
  return {
    orderId: String(row.orderId ?? row.orderID ?? ""),
    clientOrderId: String(row.clientOrderID ?? row.clientOrderId ?? ""),
    symbol: String(row.symbol ?? ""),
    side: /BUY/i.test(String(row.side ?? "")) ? "Buy" : "Sell",
    status,
    filledQty,
    avgPrice,
    cumExecValue: quoteFilled > 0 ? quoteFilled : filledQty * avgPrice,
    feeUsdt,
    feeRaw,
    feeAsset,
    rawStatus: statusRaw,
  };
}

/** BingX place-order param is newClientOrderId (letters/digits/_ only). */
function toBingxClientOrderId(clientOrderId: string): string {
  return clientOrderId.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 40);
}

async function getOrderFromHistory(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  const sym = toBingxSymbol(symbol);
  const want = toBingxClientOrderId(clientOrderId);
  try {
    const data = (await bingxRequest(
      creds,
      "GET",
      "/openApi/spot/v1/trade/historyOrders",
      { symbol: sym, pageIndex: "1", pageSize: "50" },
    )) as { orders?: Array<Record<string, unknown>> };
    const row = (data?.orders ?? []).find((o) => {
      const cid = String(o.clientOrderID ?? o.clientOrderId ?? "");
      return cid === want || cid === clientOrderId;
    });
    if (row) return parseOrder(row);
  } catch {
    /* ignore */
  }
  return null;
}

export async function getOrder(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  const sym = toBingxSymbol(symbol);
  const cid = toBingxClientOrderId(clientOrderId);
  try {
    const data = (await bingxRequest(
      creds,
      "GET",
      "/openApi/spot/v1/trade/query",
      { symbol: sym, clientOrderID: cid },
    )) as Record<string, unknown>;
    if (data && (data.orderId || data.orderID || data.status)) {
      return parseOrder(data);
    }
  } catch {
    /* order may not be indexed yet — fall through to history */
  }
  return getOrderFromHistory(creds, symbol, clientOrderId);
}

async function waitForFill(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder> {
  return pollOrderFill(
    () => getOrder(creds, symbol, clientOrderId),
    clientOrderId,
    40,
  );
}

function orderFromPlaceResponse(
  data: unknown,
  clientOrderId: string,
): SpotOrder | null {
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  if (!(row.orderId || row.orderID || row.status || row.executedQty)) {
    return null;
  }
  const order = parseOrder(row);
  if (!order.clientOrderId) {
    order.clientOrderId = toBingxClientOrderId(clientOrderId);
  }
  return isFillPollDone(order) ? order : null;
}

/** Market buy sized in quote USDT via quoteOrderQty (no base quantity). */
export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const existing = await getOrder(creds, params.symbol, params.clientOrderId);
  if (existing?.status === "Filled" || (existing && existing.filledQty > 0)) {
    return existing.status === "Filled"
      ? existing
      : waitForFill(creds, params.symbol, params.clientOrderId);
  }

  const instrument = await getInstrument(creds, params.symbol);
  const quote = Number(params.quoteUsdt.toFixed(2));
  if (!(quote > 0) || quote < instrument.minOrderAmt) {
    throw new SpotApiError(
      `сумма ${quote} USDT ниже минимума ${instrument.minOrderAmt}`,
    );
  }

  const newClientOrderId = toBingxClientOrderId(params.clientOrderId);
  try {
    const placed = await bingxRequest(
      creds,
      "POST",
      "/openApi/spot/v1/trade/order",
      {
        symbol: instrument.symbol,
        side: "BUY",
        type: "MARKET",
        quoteOrderQty: String(quote),
        newClientOrderId,
      },
    );
    const fromPlace = orderFromPlaceResponse(placed, params.clientOrderId);
    if (
      fromPlace &&
      (fromPlace.status === "Filled" || fromPlace.filledQty > 0)
    ) {
      return fromPlace;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clientOrder/i.test(msg)) {
      return waitForFill(creds, params.symbol, params.clientOrderId);
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const existing = await getOrder(creds, params.symbol, params.clientOrderId);
  if (existing?.status === "Filled" || (existing && existing.filledQty > 0)) {
    return existing.status === "Filled"
      ? existing
      : waitForFill(creds, params.symbol, params.clientOrderId);
  }

  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (!(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }

  const newClientOrderId = toBingxClientOrderId(params.clientOrderId);
  try {
    const placed = await bingxRequest(
      creds,
      "POST",
      "/openApi/spot/v1/trade/order",
      {
        symbol: instrument.symbol,
        side: "SELL",
        type: "MARKET",
        quantity: String(qty),
        newClientOrderId,
      },
    );
    const fromPlace = orderFromPlaceResponse(placed, params.clientOrderId);
    if (
      fromPlace &&
      (fromPlace.status === "Filled" || fromPlace.filledQty > 0)
    ) {
      return fromPlace;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clientOrder/i.test(msg)) {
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
  const existing = await getOrder(creds, symbol, clientOrderId);
  if (existing && isTerminal(existing.status)) return existing;
  const instrument = await getInstrument(creds, symbol);
  const newClientOrderId = toBingxClientOrderId(clientOrderId);
  try {
    await bingxRequest(creds, "POST", "/openApi/spot/v1/trade/cancel", {
      symbol: instrument.symbol,
      clientOrderID: newClientOrderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/not found|already|does not exist|100400/i.test(msg)) throw err;
  }
  return getOrder(creds, symbol, clientOrderId);
}

export async function placeIocBuy(
  creds: SpotCreds,
  params: PlaceIocBuyParams,
): Promise<SpotOrder> {
  if (!params.assumeNew) {
    const existing = await getOrder(creds, params.symbol, params.clientOrderId);
    if (existing && isTerminal(existing.status)) return existing;
  }

  const instrument = await getInstrument(creds, params.symbol);
  const price = roundToTick(params.limitPrice, instrument.tickSize);
  if (!(price > 0)) throw new SpotApiError(`bad limitPrice ${params.limitPrice}`);
  const qty = floorToStep(params.quoteUsdt / price, instrument.qtyStep);
  if (!(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(`ioc buy qty ${qty} ниже минимума ${instrument.minOrderQty}`);
  }
  const newClientOrderId = toBingxClientOrderId(params.clientOrderId);
  try {
    const placed = await bingxRequest(
      creds,
      "POST",
      "/openApi/spot/v1/trade/order",
      {
        symbol: instrument.symbol,
        side: "BUY",
        type: "LIMIT",
        timeInForce: "IOC",
        quantity: String(qty),
        price: String(price),
        newClientOrderId,
      },
    );
    const fromPlace = orderFromPlaceResponse(placed, params.clientOrderId);
    if (fromPlace && isTerminal(fromPlace.status)) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clientOrder/i.test(msg)) {
      return waitForFill(creds, params.symbol, params.clientOrderId);
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId);
}

export async function placeIocSell(
  creds: SpotCreds,
  params: PlaceIocSellParams,
): Promise<SpotOrder> {
  if (!params.assumeNew) {
    const existing = await getOrder(creds, params.symbol, params.clientOrderId);
    if (existing && isTerminal(existing.status)) return existing;
  }

  const instrument = await getInstrument(creds, params.symbol);
  const price = roundToTick(params.limitPrice, instrument.tickSize);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (!(price > 0) || !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(`ioc sell bad qty/price qty=${qty} px=${price}`);
  }
  const newClientOrderId = toBingxClientOrderId(params.clientOrderId);
  try {
    const placed = await bingxRequest(
      creds,
      "POST",
      "/openApi/spot/v1/trade/order",
      {
        symbol: instrument.symbol,
        side: "SELL",
        type: "LIMIT",
        timeInForce: "IOC",
        quantity: String(qty),
        price: String(price),
        newClientOrderId,
      },
    );
    const fromPlace = orderFromPlaceResponse(placed, params.clientOrderId);
    if (fromPlace && isTerminal(fromPlace.status)) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clientOrder/i.test(msg)) {
      return waitForFill(creds, params.symbol, params.clientOrderId);
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId);
}
