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

const BASE = "https://api.coinw.com";
const PRIVATE = "/api/v1/private?command=";

/** CAD `BTC/USDT` → CoinW `BTC_USDT` */
export function toCoinwSymbol(symbol: string): string {
  const s = symbol.trim().toUpperCase().replace(/-/g, "_");
  if (s.includes("/")) {
    const [base, quote] = s.split("/");
    return `${base}_${quote}`;
  }
  if (s.includes("_")) return s;
  // BTCUSDT → BTC_USDT
  for (const q of ["USDT", "USDC", "BTC", "ETH"]) {
    if (s.endsWith(q) && s.length > q.length) {
      return `${s.slice(0, -q.length)}_${q}`;
    }
  }
  return s;
}

function md5Upper(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex").toUpperCase();
}

function signParams(
  apiKey: string,
  secretKey: string,
  params: Record<string, string>,
): { sign: string; withKey: Record<string, string> } {
  const withKey: Record<string, string> = { ...params, api_key: apiKey };
  const sorted = Object.keys(withKey).sort();
  const body =
    sorted.map((k) => `${k}=${withKey[k]}`).join("&") +
    `&secret_key=${secretKey}`;
  return { sign: md5Upper(body), withKey };
}

async function coinwPrivate(
  creds: SpotCreds,
  command: string,
  params: Record<string, string> = {},
): Promise<unknown> {
  const { sign, withKey } = signParams(creds.apiKey, creds.apiSecret, params);
  const qs = Object.keys(withKey)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(withKey[k]!)}`)
    .join("&");
  const url = `${BASE}${PRIVATE}${encodeURIComponent(command)}&sign=${sign}&${qs}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: {
    code?: string | number;
    msg?: string;
    success?: boolean;
    data?: unknown;
  };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new SpotApiError(`coinw HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const ok =
    (String(json.code ?? "") === "200" || json.success === true) &&
    res.ok;
  if (!ok) {
    throw new SpotApiError(
      `coinw ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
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
  if (u === "3") return "Filled";
  if (u === "4") return "Cancelled";
  if (u === "2") return "PartiallyFilled";
  if (u === "1") return "New";
  return "unknown";
}

function parseOrder(
  row: Record<string, unknown>,
  fallbackId: string,
): SpotOrder {
  const filledQty = Number(
    row.success_total ?? row.filledQty ?? row.dealAmount ?? 0,
  );
  const avgPrice = (() => {
    const successAmt = Number(row.success_amount ?? 0);
    if (filledQty > 0 && successAmt > 0) return successAmt / filledQty;
    return Number(row.rate ?? row.price ?? row.avgPrice ?? 0);
  })();
  const dealQuote = Number(
    row.success_amount ?? filledQty * avgPrice,
  );
  const fee = Number(row.fee ?? 0);
  const sideRaw = String(row.type ?? "").toLowerCase();
  const side: SpotOrderSide =
    sideRaw === "1" || sideRaw === "sell" ? "Sell" : "Buy";
  const orderId = String(
    row.orderNumber ?? row.orderId ?? fallbackId ?? "",
  );
  return {
    orderId,
    clientOrderId: String(row.out_trade_no ?? orderId),
    symbol: String(row.currencyPair ?? row.symbol ?? "").toUpperCase(),
    side,
    status: mapStatus(String(row.status ?? "")),
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : 0,
    cumExecValue: Number.isFinite(dealQuote) ? dealQuote : 0,
    feeUsdt: Number.isFinite(fee) ? Math.abs(fee) : 0,
    rawStatus: String(row.status ?? ""),
  };
}

type SymbolRow = {
  currencyPair?: string;
  currencyBase?: string;
  currencyQuote?: string;
  pricePrecision?: number;
  countPrecision?: number;
  minBuyCount?: string;
  minBuyAmount?: string;
};

let symbolCache: { at: number; rows: SymbolRow[] } | null = null;

async function loadSymbols(): Promise<SymbolRow[]> {
  if (symbolCache && Date.now() - symbolCache.at < 60_000) {
    return symbolCache.rows;
  }
  const res = await fetch(
    `${BASE}/api/v1/public?command=returnSymbol`,
    { signal: AbortSignal.timeout(15_000) },
  );
  const json = (await res.json()) as {
    code?: string | number;
    success?: boolean;
    data?: SymbolRow[];
  };
  const ok =
    String(json.code ?? "") === "200" || json.success === true;
  if (!res.ok || !ok) {
    throw new SpotApiError("coinw: returnSymbol failed");
  }
  const rows = Array.isArray(json.data) ? json.data : [];
  symbolCache = { at: Date.now(), rows };
  return rows;
}

export async function getInstrument(
  _creds: SpotCreds,
  symbol: string,
): Promise<SpotInstrument> {
  const sym = toCoinwSymbol(symbol);
  const rows = await loadSymbols();
  const row = rows.find(
    (r) => String(r.currencyPair ?? "").toUpperCase() === sym,
  );
  if (!row) throw new SpotApiError(`instrument not found: ${sym}`);
  const basePrec = Number(row.countPrecision ?? 6);
  const quotePrec = Number(row.pricePrecision ?? 2);
  const qtyStep = basePrec >= 0 ? Number(`1e-${basePrec}`) : 0.000001;
  const tick = quotePrec >= 0 ? Number(`1e-${quotePrec}`) : 0.01;
  return {
    symbol: sym,
    baseCoin: String(row.currencyBase ?? "").toUpperCase(),
    quoteCoin: String(row.currencyQuote ?? "USDT").toUpperCase(),
    minOrderQty: Number(row.minBuyCount ?? 0),
    minOrderAmt: Number(row.minBuyAmount ?? 0),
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
    const data = (await coinwPrivate(creds, "returnOrderStatus", {
      orderNumber: orderId,
    })) as Record<string, unknown> | null;
    if (data && (data.orderNumber != null || data.status != null)) {
      return parseOrder(data, orderId);
    }
  } catch {
    /* none */
  }
  return null;
}

/**
 * Look up by exchange orderNumber. out_trade_no is not queryable via status API.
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
  const raw = (preferred ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 50);
  if (raw.length >= 8) return raw;
  return `cw${randomBytes(8).toString("hex")}`;
}

export async function placeMarketBuy(
  creds: SpotCreds,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const sym = toCoinwSymbol(params.symbol);
  const funds = Number(params.quoteUsdt.toFixed(2));
  if (!(funds > 0)) throw new SpotApiError("coinw: quoteUsdt must be > 0");
  const outTradeNo = clientOid(params.clientOrderId);
  const data = (await coinwPrivate(creds, "doTrade", {
    symbol: sym,
    type: "0",
    isMarket: "true",
    funds: String(funds),
    out_trade_no: outTradeNo,
  })) as { orderNumber?: string | number } | null;
  const orderId = String(data?.orderNumber ?? "");
  if (!orderId) throw new SpotApiError("coinw: doTrade missing orderNumber");
  return waitForFill(creds, orderId);
}

export async function placeMarketSell(
  creds: SpotCreds,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const sym = toCoinwSymbol(params.symbol);
  const instrument = await getInstrument(creds, params.symbol);
  const qty = floorToStep(params.baseQty, instrument.qtyStep);
  if (instrument.minOrderQty > 0 && !(qty >= instrument.minOrderQty)) {
    throw new SpotApiError(
      `qty ${qty} ниже минимума ${instrument.minOrderQty}`,
    );
  }
  const outTradeNo = clientOid(params.clientOrderId);
  const data = (await coinwPrivate(creds, "doTrade", {
    symbol: sym,
    type: "1",
    isMarket: "true",
    amount: String(qty),
    out_trade_no: outTradeNo,
  })) as { orderNumber?: string | number } | null;
  const orderId = String(data?.orderNumber ?? "");
  if (!orderId) throw new SpotApiError("coinw: doTrade missing orderNumber");
  return waitForFill(creds, orderId);
}
