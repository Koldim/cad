import type { ExchangeId } from "@cad/shared";

export type SpotCreds = {
  exchange: ExchangeId;
  apiKey: string;
  apiSecret: string;
  passphrase: string | null;
};

export type SpotInstrument = {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  minOrderQty: number;
  minOrderAmt: number;
  qtyStep: number;
  tickSize: number;
};

export type SpotOrderSide = "Buy" | "Sell";

export type SpotOrderStatus =
  | "New"
  | "PartiallyFilled"
  | "Filled"
  | "Cancelled"
  | "Rejected"
  | "PartiallyFilledCanceled"
  | "Untriggered"
  | "Triggered"
  | "Deactivated"
  | "unknown";

export type SpotOrder = {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  side: SpotOrderSide;
  status: SpotOrderStatus;
  /** Base qty filled */
  filledQty: number;
  /** Average fill price */
  avgPrice: number;
  /** Quote spent/received if known */
  cumExecValue: number;
  feeUsdt: number;
  /** Raw fee amount in `feeAsset` (legs R2). Optional for legacy adapters. */
  feeRaw?: number;
  /** Fee currency as reported by venue (e.g. USDT, NEAR). null/undefined = unknown. */
  feeAsset?: string | null;
  rawStatus: string;
};

export type PlaceMarketBuyParams = {
  symbol: string; // BASE/USDT
  quoteUsdt: number;
  clientOrderId: string;
};

export type PlaceMarketSellParams = {
  symbol: string;
  baseQty: number;
  clientOrderId: string;
};

/** Limit IOC buy sized from quote USDT at limitPrice (base = quote/price). */
export type PlaceIocBuyParams = {
  symbol: string;
  quoteUsdt: number;
  limitPrice: number;
  clientOrderId: string;
  /**
   * Fresh clientOrderId (Legs UUID) — skip pre-place getOrder.
   * Duplicate / retry still falls back to lookup + waitForFill.
   */
  assumeNew?: boolean;
};

/** Limit IOC sell of baseQty at limitPrice. */
export type PlaceIocSellParams = {
  symbol: string;
  baseQty: number;
  limitPrice: number;
  clientOrderId: string;
  /** See PlaceIocBuyParams.assumeNew */
  assumeNew?: boolean;
};

/** Reserved for unsupported venues; buy/sell currently cover bybit/gate/bingx. */
export class SpotUnsupportedError extends Error {
  constructor(exchange: ExchangeId) {
    super(`Spot не поддерживается для ${exchange}`);
    this.name = "SpotUnsupportedError";
  }
}

export class SpotApiError extends Error {
  constructor(
    message: string,
    readonly code?: string | number,
  ) {
    super(message);
    this.name = "SpotApiError";
  }
}
