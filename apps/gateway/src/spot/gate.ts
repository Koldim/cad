import { createHash } from "node:crypto";
import { hmacSha512 } from "../crypto.js";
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

const HOST = "https://api.gateio.ws";

/** CAD `BTC/USDT` → Gate `BTC_USDT` */
function toGatePair(symbol: string): string {
  const [base, quote] = symbol.split("/");
  return `${(base ?? "").toUpperCase()}_${(quote ?? "USDT").toUpperCase()}`;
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

async function gateRequest(
  creds: SpotCreds,
  method: "GET" | "POST" | "DELETE",
  path: string,
  query: Record<string, string> = {},
  bodyObj?: Record<string, unknown>,
): Promise<unknown> {
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const body = bodyObj ? JSON.stringify(bodyObj) : "";
  const ts = Math.floor(Date.now() / 1000).toString();
  const bodySha = createHash("sha512").update(body).digest("hex");
  const signPayload = `${method}\n${path}\n${qs}\n${bodySha}\n${ts}`;
  const sign = hmacSha512(creds.apiSecret, signPayload);
  const url = `${HOST}${path}${qs ? `?${qs}` : ""}`;
  const res = await fetch(url, {
    method,
    headers: {
      KEY: creds.apiKey,
      Timestamp: ts,
      SIGN: sign,
      Accept: "application/json",
      ...(method === "POST" || method === "DELETE"
        ? { "Content-Type": "application/json" }
        : {}),
    },
    body: method === "POST" || (method === "DELETE" && body)
      ? body
      : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SpotApiError(`gate HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg =
      typeof json === "object" && json && "message" in json
        ? String((json as { message?: string }).message)
        : text.slice(0, 200);
    throw new SpotApiError(`gate HTTP ${res.status}: ${msg}`, res.status);
  }
  return json;
}

export async function getInstrument(
  creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  return cachedInstrument("gate", symbol, async () => {
    const pair = toGatePair(symbol);
    const row = (await gateRequest(
      creds,
      "GET",
      `/api/v4/spot/currency_pairs/${pair}`,
    )) as {
      id?: string;
      base?: string;
      quote?: string;
      min_base_amount?: string;
      min_quote_amount?: string;
      amount_precision?: number;
      precision?: number;
    };
    const qtyStep = Math.pow(10, -(row.amount_precision ?? 6));
    return {
      symbol: pair,
      baseCoin: String(row.base ?? ""),
      quoteCoin: String(row.quote ?? "USDT"),
      minOrderQty: Number(row.min_base_amount ?? 0),
      minOrderAmt: Number(row.min_quote_amount ?? 0),
      qtyStep: qtyStep > 0 ? qtyStep : 0.000001,
      tickSize: Math.pow(10, -(row.precision ?? 2)),
    };
  });
}

function orderFromPlaceResponse(data: unknown): SpotOrder | null {
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  if (!(row.id || row.status)) return null;
  // Prefer explicit filled_amount so open orders don't look filled via `amount`.
  const filledRaw = row.filled_amount;
  if (filledRaw != null && filledRaw !== "") {
    row.filled_amount = filledRaw;
  } else if (String(row.status ?? "") === "open") {
    row.filled_amount = "0";
  }
  const order = parseOrder(row);
  return isFillPollDone(order) ? order : null;
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.filled_amount ?? row.amount ?? 0);
  const filledTotal = Number(row.filled_total ?? 0);
  const avgPrice =
    filledQty > 0 ? filledTotal / filledQty : Number(row.price ?? 0);
  const fee = Number(row.fee ?? 0);
  const statusRaw = String(row.status ?? "");
  let status: SpotOrder["status"] = "unknown";
  if (statusRaw === "closed" || statusRaw === "filled") status = "Filled";
  else if (statusRaw === "cancelled" || statusRaw === "canceled")
    status = "Cancelled";
  else if (statusRaw === "open") status = "New";
  return {
    orderId: String(row.id ?? ""),
    clientOrderId: String(row.text ?? "").replace(/^t-/, ""),
    symbol: String(row.currency_pair ?? ""),
    side: String(row.side ?? "").toLowerCase() === "buy" ? "Buy" : "Sell",
    status,
    filledQty,
    avgPrice,
    cumExecValue: filledTotal,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    feeRaw: Number.isFinite(fee) ? Math.abs(fee) : 0,
    feeAsset: String(row.fee_currency ?? "").trim().toUpperCase() || null,
    rawStatus: statusRaw,
  };
}

/** Gate `text` max 30 chars — must match what placeMarket* sends. */
function gateOrderText(clientOrderId: string): string {
  return `t-${clientOrderId}`.slice(0, 30);
}

function matchesGateOrderText(
  rowText: string,
  clientOrderId: string,
): boolean {
  const text = gateOrderText(clientOrderId);
  const raw = String(rowText ?? "");
  return raw === text || raw.includes(text) || text.includes(raw);
}

export async function getOrder(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  const pair = toGatePair(symbol);
  try {
    const open = (await gateRequest(creds, "GET", "/api/v4/spot/open_orders", {
      currency_pair: pair,
    })) as Array<{
      orders?: Array<Record<string, unknown>>;
    }>;
    for (const group of open ?? []) {
      for (const o of group.orders ?? []) {
        if (matchesGateOrderText(String(o.text ?? ""), clientOrderId)) {
          return parseOrder(o);
        }
      }
    }
  } catch {
    /* ignore */
  }
  try {
    const hist = (await gateRequest(creds, "GET", "/api/v4/spot/orders", {
      currency_pair: pair,
      status: "finished",
      limit: "50",
    })) as Array<Record<string, unknown>>;
    const hit = (hist ?? []).find((o) =>
      matchesGateOrderText(String(o.text ?? ""), clientOrderId),
    );
    if (hit) return parseOrder(hit);
  } catch {
    /* ignore */
  }
  return null;
}

async function waitForFill(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder> {
  return pollOrderFill(
    () => getOrder(creds, symbol, clientOrderId),
    clientOrderId,
    25,
  );
}

/** Market buy sized in quote USDT (Gate: amount = quote for market buy). */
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

  const text = gateOrderText(params.clientOrderId);
  try {
    await gateRequest(creds, "POST", "/api/v4/spot/orders", {}, {
      currency_pair: instrument.symbol,
      side: "buy",
      type: "market",
      account: "spot",
      time_in_force: "ioc",
      amount: String(quote),
      text,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|LABEL|text/i.test(msg)) {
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

  const text = gateOrderText(params.clientOrderId);
  try {
    await gateRequest(creds, "POST", "/api/v4/spot/orders", {}, {
      currency_pair: instrument.symbol,
      side: "sell",
      type: "market",
      account: "spot",
      time_in_force: "ioc",
      amount: String(qty),
      text,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|LABEL|text/i.test(msg)) {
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
  if (!existing?.orderId) return existing;
  const pair = toGatePair(symbol);
  try {
    await gateRequest(
      creds,
      "DELETE",
      `/api/v4/spot/orders/${existing.orderId}`,
      { currency_pair: pair },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/ORDER_NOT_FOUND|not found|already|CANCEL/i.test(msg)) throw err;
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
  const text = gateOrderText(params.clientOrderId);
  try {
    const placed = await gateRequest(creds, "POST", "/api/v4/spot/orders", {}, {
      currency_pair: instrument.symbol,
      side: "buy",
      type: "limit",
      account: "spot",
      time_in_force: "ioc",
      amount: String(qty),
      price: String(price),
      text,
    });
    const fromPlace = orderFromPlaceResponse(placed);
    if (fromPlace) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|LABEL|text/i.test(msg)) {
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
  const text = gateOrderText(params.clientOrderId);
  try {
    const placed = await gateRequest(creds, "POST", "/api/v4/spot/orders", {}, {
      currency_pair: instrument.symbol,
      side: "sell",
      type: "limit",
      account: "spot",
      time_in_force: "ioc",
      amount: String(qty),
      price: String(price),
      text,
    });
    const fromPlace = orderFromPlaceResponse(placed);
    if (fromPlace) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|LABEL|text/i.test(msg)) {
      return waitForFill(creds, params.symbol, params.clientOrderId);
    }
    throw err;
  }
  return waitForFill(creds, params.symbol, params.clientOrderId);
}
