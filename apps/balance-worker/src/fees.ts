import { createHmac } from "node:crypto";
import type { ExchangeId, FeeTable } from "@cad/shared";
import type { Creds } from "./credentials.js";
import { hmacSha256, hmacSha512 } from "./crypto.js";

/**
 * Fetch account spot taker rates using stored API keys.
 * Withdraw fee stays as configured withdraw_pct (per-coin withdraw fees vary;
 * set FEE_WITHDRAW_PCT / admin override for a conservative %).
 */

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

function requirePassphrase(creds: Creds, exchange: string): string {
  const p = creds.passphrase?.trim();
  if (!p) throw new Error(`${exchange}: passphrase required`);
  return p;
}

export async function fetchAccountTakerFee(
  exchange: ExchangeId,
  creds: Creds,
): Promise<number | null> {
  try {
    switch (exchange) {
      case "bybit":
        return await bybitTaker(creds);
      case "gate":
        return await gateTaker(creds);
      case "bingx":
        return await bingxTaker(creds);
      case "okx":
        return await okxTaker(creds);
      case "kucoin":
        // No reliable public taker endpoint without trade history; keep env default.
        return null;
      case "bitunix":
        return null;
      case "coinw":
        return null;
      case "phemex":
        return null;
      case "xt":
        return null;
      case "blofin":
        return null;
    }
  } catch (err) {
    console.warn(
      `[fees] ${exchange} fetch failed:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

export type FeeRefreshResult = {
  fees: FeeTable;
  /** Exchanges that returned a live taker rate this pass. */
  live: ExchangeId[];
  source: "account_api" | "env_fallback" | "mixed";
};

export async function refreshFeeTable(
  creds: Map<ExchangeId, Creds>,
  base: FeeTable,
): Promise<FeeRefreshResult> {
  const next: FeeTable = {
    taker: { ...base.taker },
    withdraw_pct: base.withdraw_pct,
  };
  const live: ExchangeId[] = [];
  for (const [ex, c] of creds) {
    const t = await fetchAccountTakerFee(ex, c);
    if (t != null && Number.isFinite(t) && t >= 0) {
      next.taker[ex] = t;
      live.push(ex);
    }
  }
  const source =
    live.length === 0
      ? "env_fallback"
      : live.length >= creds.size
        ? "account_api"
        : "mixed";
  return { fees: next, live, source };
}

async function bybitTaker(creds: Creds): Promise<number | null> {
  const ts = Date.now().toString();
  const query = "category=spot";
  const prehash = `${ts}${creds.apiKey}5000${query}`;
  const sign = hmacSha256(creds.apiSecret, prehash);
  const res = await fetch(
    `https://api.bybit.com/v5/account/fee-rate?${query}`,
    {
      headers: {
        "X-BAPI-API-KEY": creds.apiKey,
        "X-BAPI-TIMESTAMP": ts,
        "X-BAPI-RECV-WINDOW": "5000",
        "X-BAPI-SIGN": sign,
      },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as {
    retCode?: number;
    result?: { list?: Array<{ takerFeeRate?: string }> };
  };
  if (json.retCode !== 0) throw new Error(`retCode ${json.retCode}`);
  const rate = Number(json.result?.list?.[0]?.takerFeeRate);
  return Number.isFinite(rate) ? rate : null;
}

async function gateTaker(creds: Creds): Promise<number | null> {
  const ts = Math.floor(Date.now() / 1000).toString();
  const method = "GET";
  const path = "/api/v4/wallet/fee";
  const query = "";
  const crypto = await import("node:crypto");
  const bodySha = crypto.createHash("sha512").update("").digest("hex");
  const signPayload = `${method}\n${path}\n${query}\n${bodySha}\n${ts}`;
  const sign = hmacSha512(creds.apiSecret, signPayload);
  const res = await fetch(`https://api.gateio.ws${path}`, {
    headers: {
      KEY: creds.apiKey,
      Timestamp: ts,
      SIGN: sign,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as {
    taker_fee?: string;
    spot_taker_fee?: string;
  };
  const rate = Number(json.taker_fee ?? json.spot_taker_fee);
  return Number.isFinite(rate) ? rate : null;
}

async function bingxTaker(creds: Creds): Promise<number | null> {
  const ts = Date.now().toString();
  const params = `timestamp=${ts}`;
  const sign = hmacSha256(creds.apiSecret, params);
  const res = await fetch(
    `https://open-api.bingx.com/openApi/spot/v1/user/commissionRate?${params}&signature=${sign}`,
    {
      headers: { "X-BX-APIKEY": creds.apiKey },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: number;
    data?: { takerCommissionRate?: string | number; taker?: string | number };
  };
  if (json.code != null && json.code !== 0) {
    throw new Error(`code ${json.code}`);
  }
  const raw = json.data?.takerCommissionRate ?? json.data?.taker;
  const rate = Number(raw);
  // BingX sometimes returns percent (e.g. 0.1) — normalize if > 1%
  if (!Number.isFinite(rate)) return null;
  return rate > 0.05 ? rate / 100 : rate;
}

async function okxTaker(creds: Creds): Promise<number | null> {
  const passphrase = requirePassphrase(creds, "okx");
  const ts = new Date().toISOString();
  const method = "GET";
  const path = "/api/v5/account/trade-fee";
  const qs = "instType=SPOT&instId=BTC-USDT";
  const requestPath = `${path}?${qs}`;
  const prehash = `${ts}${method}${requestPath}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const res = await fetch(`https://www.okx.com${requestPath}`, {
    headers: {
      "OK-ACCESS-KEY": creds.apiKey,
      "OK-ACCESS-SIGN": sign,
      "OK-ACCESS-TIMESTAMP": ts,
      "OK-ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: string;
    data?: Array<{ taker?: string | number }>;
  };
  if (json.code != null && json.code !== "0") {
    throw new Error(`code ${json.code}`);
  }
  const rate = Number(json.data?.[0]?.taker);
  if (!Number.isFinite(rate)) return null;
  // OKX may return negative for rebate; use abs for fee fraction.
  const abs = Math.abs(rate);
  return abs > 0.05 ? abs / 100 : abs;
}
