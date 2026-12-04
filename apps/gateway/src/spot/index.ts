import type { ExchangeId } from "@cad/shared";
import type pg from "pg";
import { loadSpotCredentials } from "./credentials.js";
import * as bybit from "./bybit.js";
import * as gate from "./gate.js";
import * as bingx from "./bingx.js";
import * as okx from "./okx.js";
import * as kucoin from "./kucoin.js";
import * as bitunix from "./bitunix.js";
import * as coinw from "./coinw.js";
import * as phemex from "./phemex.js";
import * as xt from "./xt.js";
import * as blofin from "./blofin.js";
import { opsError, opsLog } from "../opsLog.js";
import type {
  PlaceIocBuyParams,
  PlaceIocSellParams,
  PlaceMarketBuyParams,
  PlaceMarketSellParams,
  SpotCreds,
  SpotInstrument,
  SpotOrder,
} from "./types.js";
import { SpotUnsupportedError } from "./types.js";

export {
  SpotApiError,
  SpotUnsupportedError,
  type SpotCreds,
  type SpotInstrument,
  type SpotOrder,
} from "./types.js";

async function requireCreds(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
): Promise<SpotCreds> {
  const creds = await loadSpotCredentials(db, masterKey, exchange);
  if (!creds) {
    throw new Error(`Нет ключей для ${exchange}`);
  }
  return creds;
}

export async function spotGetInstrument(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  symbol: string,
): Promise<SpotInstrument> {
  const creds = await requireCreds(db, masterKey, exchange);
  switch (exchange) {
    case "bybit":
      return bybit.getInstrument(creds, symbol);
    case "gate":
      return gate.getInstrument(creds, symbol);
    case "bingx":
      return bingx.getInstrument(creds, symbol);
    case "okx":
      return okx.getInstrument(creds, symbol);
    case "kucoin":
      return kucoin.getInstrument(creds, symbol);
    case "bitunix":
      return bitunix.getInstrument(creds, symbol);
    case "coinw":
      return coinw.getInstrument(creds, symbol);
    case "phemex":
      return phemex.getInstrument(creds, symbol);
    case "xt":
      return xt.getInstrument(creds, symbol);
    case "blofin":
      return blofin.getInstrument(creds, symbol);
  }
}

export async function spotGetOrder(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  const creds = await requireCreds(db, masterKey, exchange);
  switch (exchange) {
    case "bybit":
      return bybit.getOrder(creds, symbol, clientOrderId);
    case "gate":
      return gate.getOrder(creds, symbol, clientOrderId);
    case "bingx":
      return bingx.getOrder(creds, symbol, clientOrderId);
    case "okx":
      return okx.getOrder(creds, symbol, clientOrderId);
    case "kucoin":
      return kucoin.getOrder(creds, symbol, clientOrderId);
    case "bitunix":
      return bitunix.getOrder(creds, symbol, clientOrderId);
    case "coinw":
      return coinw.getOrder(creds, symbol, clientOrderId);
    case "phemex":
      return phemex.getOrder(creds, symbol, clientOrderId);
    case "xt":
      return xt.getOrder(creds, symbol, clientOrderId);
    case "blofin":
      return blofin.getOrder(creds, symbol, clientOrderId);
  }
}

export async function spotMarketBuy(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  params: PlaceMarketBuyParams,
): Promise<SpotOrder> {
  const creds = await requireCreds(db, masterKey, exchange);
  try {
    let order;
    switch (exchange) {
      case "bybit":
        order = await bybit.placeMarketBuy(creds, params);
        break;
      case "gate":
        order = await gate.placeMarketBuy(creds, params);
        break;
      case "bingx":
        order = await bingx.placeMarketBuy(creds, params);
        break;
      case "okx":
        order = await okx.placeMarketBuy(creds, params);
        break;
      case "kucoin":
        order = await kucoin.placeMarketBuy(creds, params);
        break;
      case "bitunix":
        order = await bitunix.placeMarketBuy(creds, params);
        break;
      case "coinw":
        order = await coinw.placeMarketBuy(creds, params);
        break;
      case "phemex":
        order = await phemex.placeMarketBuy(creds, params);
        break;
      case "xt":
        order = await xt.placeMarketBuy(creds, params);
        break;
      case "blofin":
        order = await blofin.placeMarketBuy(creds, params);
        break;
    }
    opsLog({
      scope: "spot",
      message: "market buy ok",
      exchange,
      symbol: params.symbol,
      phase: "buy",
      meta: {
        quoteUsdt: params.quoteUsdt,
        clientOrderId: params.clientOrderId,
        filledQty: order.filledQty,
        status: order.rawStatus,
      },
    });
    return order;
  } catch (err) {
    opsError("spot", "market buy failed", err, {
      exchange,
      symbol: params.symbol,
      phase: "buy",
      meta: {
        quoteUsdt: params.quoteUsdt,
        clientOrderId: params.clientOrderId,
      },
    });
    throw err;
  }
}

export async function spotMarketSell(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  params: PlaceMarketSellParams,
): Promise<SpotOrder> {
  const creds = await requireCreds(db, masterKey, exchange);
  try {
    let order;
    switch (exchange) {
      case "bybit":
        order = await bybit.placeMarketSell(creds, params);
        break;
      case "gate":
        order = await gate.placeMarketSell(creds, params);
        break;
      case "bingx":
        order = await bingx.placeMarketSell(creds, params);
        break;
      case "okx":
        order = await okx.placeMarketSell(creds, params);
        break;
      case "kucoin":
        order = await kucoin.placeMarketSell(creds, params);
        break;
      case "bitunix":
        order = await bitunix.placeMarketSell(creds, params);
        break;
      case "coinw":
        order = await coinw.placeMarketSell(creds, params);
        break;
      case "phemex":
        order = await phemex.placeMarketSell(creds, params);
        break;
      case "xt":
        order = await xt.placeMarketSell(creds, params);
        break;
      case "blofin":
        order = await blofin.placeMarketSell(creds, params);
        break;
    }
    opsLog({
      scope: "spot",
      message: "market sell ok",
      exchange,
      symbol: params.symbol,
      phase: "sell",
      meta: {
        baseQty: params.baseQty,
        clientOrderId: params.clientOrderId,
        filledQty: order.filledQty,
        status: order.rawStatus,
      },
    });
    return order;
  } catch (err) {
    opsError("spot", "market sell failed", err, {
      exchange,
      symbol: params.symbol,
      phase: "sell",
      meta: {
        baseQty: params.baseQty,
        clientOrderId: params.clientOrderId,
      },
    });
    throw err;
  }
}

/** Stable client order id (≤36 chars). kind: b=buy u=unwind s=sell */
export function makeClientOrderId(
  tradeId: string,
  kind: "b" | "u" | "s",
): string {
  const hex = tradeId.replace(/-/g, "").slice(0, 30);
  return `g${kind}${hex}`.slice(0, 36);
}

const IOC_CORE: ReadonlySet<ExchangeId> = new Set([
  "bybit",
  "okx",
  "gate",
  "bingx",
]);

export async function spotCancelOrder(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  symbol: string,
  clientOrderId: string,
): Promise<SpotOrder | null> {
  if (!IOC_CORE.has(exchange)) throw new SpotUnsupportedError(exchange);
  const creds = await requireCreds(db, masterKey, exchange);
  switch (exchange) {
    case "bybit":
      return bybit.cancelOrder(creds, symbol, clientOrderId);
    case "okx":
      return okx.cancelOrder(creds, symbol, clientOrderId);
    case "gate":
      return gate.cancelOrder(creds, symbol, clientOrderId);
    case "bingx":
      return bingx.cancelOrder(creds, symbol, clientOrderId);
    default:
      throw new SpotUnsupportedError(exchange);
  }
}

export async function spotIocBuy(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  params: PlaceIocBuyParams,
): Promise<SpotOrder> {
  if (!IOC_CORE.has(exchange)) throw new SpotUnsupportedError(exchange);
  const creds = await requireCreds(db, masterKey, exchange);
  try {
    let order: SpotOrder;
    switch (exchange) {
      case "bybit":
        order = await bybit.placeIocBuy(creds, params);
        break;
      case "okx":
        order = await okx.placeIocBuy(creds, params);
        break;
      case "gate":
        order = await gate.placeIocBuy(creds, params);
        break;
      case "bingx":
        order = await bingx.placeIocBuy(creds, params);
        break;
      default:
        throw new SpotUnsupportedError(exchange);
    }
    opsLog({
      scope: "spot",
      message: "ioc buy ok",
      exchange,
      symbol: params.symbol,
      phase: "buy",
      meta: {
        quoteUsdt: params.quoteUsdt,
        limitPrice: params.limitPrice,
        clientOrderId: params.clientOrderId,
        filledQty: order.filledQty,
        status: order.rawStatus,
      },
    });
    return order;
  } catch (err) {
    opsError("spot", "ioc buy failed", err, {
      exchange,
      symbol: params.symbol,
      phase: "buy",
      meta: {
        quoteUsdt: params.quoteUsdt,
        limitPrice: params.limitPrice,
        clientOrderId: params.clientOrderId,
      },
    });
    throw err;
  }
}

export async function spotIocSell(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  params: PlaceIocSellParams,
): Promise<SpotOrder> {
  if (!IOC_CORE.has(exchange)) throw new SpotUnsupportedError(exchange);
  const creds = await requireCreds(db, masterKey, exchange);
  try {
    let order: SpotOrder;
    switch (exchange) {
      case "bybit":
        order = await bybit.placeIocSell(creds, params);
        break;
      case "okx":
        order = await okx.placeIocSell(creds, params);
        break;
      case "gate":
        order = await gate.placeIocSell(creds, params);
        break;
      case "bingx":
        order = await bingx.placeIocSell(creds, params);
        break;
      default:
        throw new SpotUnsupportedError(exchange);
    }
    opsLog({
      scope: "spot",
      message: "ioc sell ok",
      exchange,
      symbol: params.symbol,
      phase: "sell",
      meta: {
        baseQty: params.baseQty,
        limitPrice: params.limitPrice,
        clientOrderId: params.clientOrderId,
        filledQty: order.filledQty,
        status: order.rawStatus,
      },
    });
    return order;
  } catch (err) {
    opsError("spot", "ioc sell failed", err, {
      exchange,
      symbol: params.symbol,
      phase: "sell",
      meta: {
        baseQty: params.baseQty,
        limitPrice: params.limitPrice,
        clientOrderId: params.clientOrderId,
      },
    });
    throw err;
  }
}
