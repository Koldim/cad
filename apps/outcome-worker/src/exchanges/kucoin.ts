import { createHmac } from "node:crypto";
import type { DepositLeg, FillLeg, WithdrawLeg } from "@cad/shared";
import type { Creds } from "../credentials.js";
import { exchangeGet } from "../http.js";
import {
  assetFromSymbol,
  mapFillSide,
  mapTransferStatus,
  msFromSecOrMs,
  num,
  str,
} from "../normalize.js";

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

function requirePassphrase(creds: Creds): string {
  const p = creds.passphrase?.trim();
  if (!p) throw new Error("kucoin: passphrase required");
  return p;
}

async function kucoinGet(
  creds: Creds,
  path: string,
  query: Record<string, string>,
): Promise<unknown> {
  const passphrase = requirePassphrase(creds);
  const signedPass = hmacSha256Base64(creds.apiSecret, passphrase);
  const qs = Object.keys(query)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const ts = Date.now().toString();
  const method = "GET";
  const requestPath = qs ? `${path}?${qs}` : path;
  const prehash = `${ts}${method}${requestPath}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const url = `https://api.kucoin.com${requestPath}`;
  const { status, json, text } = await exchangeGet(url, {
    "KC-API-KEY": creds.apiKey,
    "KC-API-SIGN": sign,
    "KC-API-TIMESTAMP": ts,
    "KC-API-PASSPHRASE": signedPass,
    "KC-API-KEY-VERSION": "2",
    "Content-Type": "application/json",
  });
  if (status >= 400) {
    throw new Error(`kucoin HTTP ${status}: ${text.slice(0, 200)}`);
  }
  const body = json as { code?: string; msg?: string; data?: unknown };
  if (body.code != null && body.code !== "200000") {
    throw new Error(`kucoin code ${body.code}: ${body.msg ?? ""}`);
  }
  return body.data ?? json;
}

function normSymbol(sym: string): string {
  const parts = sym.toUpperCase().split("-");
  if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return sym;
}

export async function fetchKucoinFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<FillLeg, "id">[]> {
  const data = (await kucoinGet(creds, "/api/v1/fills", {
    startAt: String(fromMs),
    endAt: String(toMs),
    pageSize: "100",
  })) as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  const list = Array.isArray(data) ? data : (data?.items ?? []);
  return list
    .map((r) => {
      const symbol = normSymbol(str(r.symbol));
      const qty = num(r.size);
      const price = num(r.price);
      return {
        exchange: "kucoin" as const,
        exchange_trade_id: str(r.tradeId ?? r.id),
        order_id: str(r.orderId) || null,
        symbol,
        asset: assetFromSymbol(symbol),
        side: mapFillSide(r.side),
        price,
        qty,
        quote_qty: qty * price,
        fee: Math.abs(num(r.fee)),
        fee_asset: str(r.feeCurrency) || null,
        is_maker: r.liquidity === "maker" ? true : r.liquidity === "taker" ? false : null,
        executed_at: msFromSecOrMs(r.createdAt ?? r.time),
        raw: r,
      };
    })
    .filter((x) => x.exchange_trade_id);
}

export async function fetchKucoinWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const data = (await kucoinGet(creds, "/api/v1/withdrawals", {
    startAt: String(fromMs),
    endAt: String(toMs),
    pageSize: "100",
  })) as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  const list = Array.isArray(data) ? data : (data?.items ?? []);
  return list
    .map((r) => {
      const id = str(r.id);
      return {
        exchange: "kucoin" as const,
        exchange_withdraw_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: r.fee != null && r.fee !== "" ? num(r.fee) : null,
        fee_asset: str(r.currency).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.walletTxId) || null,
        to_address: str(r.address) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.createdAt),
        updated_at: r.updatedAt != null ? msFromSecOrMs(r.updatedAt) : null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchKucoinDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const data = (await kucoinGet(creds, "/api/v1/deposits", {
    startAt: String(fromMs),
    endAt: String(toMs),
    pageSize: "100",
  })) as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  const list = Array.isArray(data) ? data : (data?.items ?? []);
  return list
    .map((r) => {
      const id = str(r.id) || `${str(r.walletTxId)}:${str(r.createdAt)}`;
      return {
        exchange: "kucoin" as const,
        exchange_deposit_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: r.fee != null && r.fee !== "" ? num(r.fee) : null,
        fee_asset: str(r.currency).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.walletTxId) || null,
        to_address: str(r.address) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.createdAt),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}
