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

const BASE = "https://www.okx.com";

/** CAD `BTC/USDT` → OKX `BTC-USDT` */
export function toOkxSymbol(symbol: string): string {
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
    throw new SpotApiError("okx: passphrase обязателен (Admin → ключи)");
  }
  return p;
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

function clampClOrdId(id: string): string {
  // OKX: case-sensitive alphanumerics, ≤32
  return id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
}

async function okxRequest(
  creds: SpotCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const passphrase = requirePassphrase(creds);
  const ts = new Date().toISOString();
  const qs = Object.keys(query)
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const bodyStr = body ? JSON.stringify(body) : "";
  const requestPath = qs ? `${path}?${qs}` : path;
  const prehash = `${ts}${method}${requestPath}${bodyStr}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const url = `${BASE}${requestPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      "OK-ACCESS-KEY": creds.apiKey,
      "OK-ACCESS-SIGN": sign,
      "OK-ACCESS-TIMESTAMP": ts,
      "OK-ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: {
    code?: string;
    msg?: string;
    data?: unknown;
  };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`okx HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new SpotApiError(
      `okx HTTP ${res.status}: ${json.msg ?? text.slice(0, 200)}`,
      json.code,
    );
  }
  if (json.code != null && json.code !== "0") {
    throw new SpotApiError(
      `okx ${json.code}: ${json.msg ?? "error"}`,
      json.code,
    );
  }
  return json.data;
}

function mapStatus(raw: string): SpotOrderStatus {
  const u = raw.toLowerCase();
  if (u === "filled") return "Filled";
  if (u === "canceled" || u === "cancelled") return "Cancelled";
  if (u === "live") return "New";
  if (u === "partially_filled") return "PartiallyFilled";
  if (u === "mmp_canceled") return "Cancelled";
  return "unknown";
}

function parseOrder(row: Record<string, unknown>): SpotOrder {
  const filledQty = Number(row.accFillSz ?? row.fillSz ?? 0);
  const avgPrice = Number(row.avgPx ?? 0);
  const quote =
    filledQty > 0 && avgPrice > 0 ? filledQty * avgPrice : Number(row.sz ?? 0);
  const fee = Number(row.fee ?? 0);
  const sideRaw = String(row.side ?? "buy").toLowerCase();
  return {
    orderId: String(row.ordId ?? ""),
    clientOrderId: String(row.clOrdId ?? ""),
    symbol: String(row.instId ?? ""),
    side: (sideRaw === "sell" ? "Sell" : "Buy") as SpotOrderSide,
    status: mapStatus(String(row.state ?? "")),
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : 0,
    cumExecValue: Number.isFinite(quote) ? quote : 0,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    feeRaw: Number.isFinite(fee) ? Math.abs(fee) : 0,
    feeAsset: String(row.feeCcy ?? "").trim().toUpperCase() || null,
    rawStatus: String(row.state ?? ""),
  };
}

export async function getInstrument(
  creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  return cachedInstrument("okx", symbol, async () => {
    const instId = toOkxSymbol(symbol);
    const data = (await okxRequest(creds, "GET", "/api/v5/public/instruments", {
      instType: "SPOT",
      instId,
    })) as Array<{
      instId?: string;
      baseCcy?: string;
      quoteCcy?: string;
      minSz?: string;
      lotSz?: string;
      tickSz?: string;
    }>;
    const row = Array.isArray(data)
      ? data.find((r) => (r.instId ?? "").toUpperCase() === instId) ?? data[0]
      : null;
    if (!row) throw new SpotApiError(`instrument not found: ${instId}`);
    const lotSz = Number(row.lotSz ?? 0.000001);
    const tickSz = Number(row.tickSz ?? 0.01);
    return {
      symbol: instId,
      baseCoin: String(row.baseCcy ?? ""),
      quoteCoin: String(row.quoteCcy ?? "USDT"),
      minOrderQty: Number(row.minSz ?? 0),
      minOrderAmt: 0,
      qtyStep: lotSz > 0 ? lotSz : 0.000001,
      tickSize: tickSz > 0 ? tickSz : 0.01,
    };
  });
}

function orderFromPlaceResponse(data: unknown): SpotOrder | null {
  const row = Array.isArray(data)
    ? (data[0] as Record<string, unknown> | undefined)
    : data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : null;
  if (!row || !(row.ordId || row.clOrdId || row.state)) return null;
  // Place ack often has sCode only — need state/fills to skip poll.
  if (row.state == null && row.accFillSz == null) return null;
  const order = parseOrder(row);
  return isFillPollDone(order) ? order : null;
}

async function fetchOrderByClientId(
  creds: SpotCreds,
  instId: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  try {
    const data = (await okxRequest(creds, "GET", "/api/v5/trade/order", {
      instId,
      clOrdId: clampClOrdId(clientOrderId),
    })) as Array<Record<string, unknown>>;
    const row = Array.isArray(data) ? data[0] : null;
    if (row && (row.ordId || row.clOrdId)) return parseOrder(row);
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
  return fetchOrderByClientId(creds, toOkxSymbol(symbol), clientOrderId);
}

async function waitForFill(
  creds: SpotCreds,
  instId: string,
  clientOrderId: string,
  attempts = 25,
): Promise<SpotOrder> {
  return pollOrderFill(
    () => fetchOrderByClientId(creds, instId, clientOrderId),
    clientOrderId,
    attempts,
  );
}

export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const instId = toOkxSymbol(params.symbol);
  const clOrdId = clampClOrdId(params.clientOrderId);
  const existing = await fetchOrderByClientId(creds, instId, clOrdId);
  if (existing) {
    if (
      existing.status === "Filled" ||
      existing.filledQty > 0 ||
      existing.status === "New" ||
      existing.status === "PartiallyFilled"
    ) {
      if (existing.status === "Filled") return existing;
      return waitForFill(creds, instId, clOrdId);
    }
  }

  const quote = Number(params.quoteUsdt.toFixed(2));
  try {
    await okxRequest(creds, "POST", "/api/v5/trade/order", {}, {
      instId,
      tdMode: "cash",
      side: "buy",
      ordType: "market",
      sz: String(quote),
      tgtCcy: "quote_ccy",
      clOrdId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clOrdId|51000|51400/i.test(msg)) {
      return waitForFill(creds, instId, clOrdId);
    }
    throw err;
  }
  return waitForFill(creds, instId, clOrdId);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const instId = toOkxSymbol(params.symbol);
  const clOrdId = clampClOrdId(params.clientOrderId);
  const existing = await fetchOrderByClientId(creds, instId, clOrdId);
  if (existing) {
    if (existing.status === "Filled") return existing;
    if (
      existing.status === "New" ||
      existing.status === "PartiallyFilled" ||
      existing.filledQty > 0
    ) {
      return waitForFill(creds, instId, clOrdId);
    }
  }

  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }

  try {
    await okxRequest(creds, "POST", "/api/v5/trade/order", {}, {
      instId,
      tdMode: "cash",
      side: "sell",
      ordType: "market",
      sz: String(qty),
      tgtCcy: "base_ccy",
      clOrdId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clOrdId|51000|51400/i.test(msg)) {
      return waitForFill(creds, instId, clOrdId);
    }
    throw err;
  }
  return waitForFill(creds, instId, clOrdId);
}

export async function cancelOrder(
  creds: SpotCreds,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  const instId = toOkxSymbol(symbol);
  const clOrdId = clampClOrdId(clientOrderId);
  const existing = await fetchOrderByClientId(creds, instId, clOrdId);
  if (existing && isTerminal(existing.status)) return existing;
  try {
    await okxRequest(creds, "POST", "/api/v5/trade/cancel-order", {}, {
      instId,
      clOrdId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/51400|51401|not found|already|does not exist/i.test(msg)) throw err;
  }
  return fetchOrderByClientId(creds, instId, clOrdId);
}

export async function placeIocBuy(
  creds: SpotCreds,
  params: PlaceIocBuyParams,
): Promise<SpotOrder> {
  const instId = toOkxSymbol(params.symbol);
  const clOrdId = clampClOrdId(params.clientOrderId);
  if (!params.assumeNew) {
    const existing = await fetchOrderByClientId(creds, instId, clOrdId);
    if (existing && isTerminal(existing.status)) return existing;
  }

  const instrument = await getInstrument(creds, params.symbol);
  const price = roundToTick(params.limitPrice, instrument.tickSize);
  if (!(price > 0)) throw new SpotApiError(`bad limitPrice ${params.limitPrice}`);
  const quote = Number(params.quoteUsdt.toFixed(2));
  const qty = floorToStep(quote / price, instrument.qtyStep);
  if (!(qty > 0) || (instrument.minOrderQty > 0 && qty < instrument.minOrderQty)) {
    throw new SpotApiError(`ioc buy qty too small qty=${qty}`);
  }

  try {
    const placed = await okxRequest(creds, "POST", "/api/v5/trade/order", {}, {
      instId,
      tdMode: "cash",
      side: "buy",
      ordType: "ioc",
      sz: String(qty),
      px: String(price),
      clOrdId,
    });
    const fromPlace = orderFromPlaceResponse(placed);
    if (fromPlace) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clOrdId|51000|51400/i.test(msg)) {
      return waitForFill(creds, instId, clOrdId);
    }
    throw err;
  }
  return waitForFill(creds, instId, clOrdId);
}

export async function placeIocSell(
  creds: SpotCreds,
  params: PlaceIocSellParams,
): Promise<SpotOrder> {
  const instId = toOkxSymbol(params.symbol);
  const clOrdId = clampClOrdId(params.clientOrderId);
  if (!params.assumeNew) {
    const existing = await fetchOrderByClientId(creds, instId, clOrdId);
    if (existing && isTerminal(existing.status)) return existing;
  }

  const instrument = await getInstrument(creds, params.symbol);
  const price = roundToTick(params.limitPrice, instrument.tickSize);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (!(price > 0)) throw new SpotApiError(`ioc sell bad price ${price}`);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(`ioc sell qty ${qty} ниже минимума ${instrument.minOrderQty}`);
  }

  try {
    const placed = await okxRequest(creds, "POST", "/api/v5/trade/order", {}, {
      instId,
      tdMode: "cash",
      side: "sell",
      ordType: "ioc",
      sz: String(qty),
      px: String(price),
      clOrdId,
    });
    const fromPlace = orderFromPlaceResponse(placed);
    if (fromPlace) return fromPlace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/duplicate|clOrdId|51000|51400/i.test(msg)) {
      return waitForFill(creds, instId, clOrdId);
    }
    throw err;
  }
  return waitForFill(creds, instId, clOrdId);
}
