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
  if (!p) throw new Error("okx: passphrase required");
  return p;
}

async function okxGet(
  creds: Creds,
  path: string,
  query: Record<string, string>,
): Promise<unknown> {
  const passphrase = requirePassphrase(creds);
  const qs = Object.keys(query)
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const ts = new Date().toISOString();
  const method = "GET";
  const requestPath = qs ? `${path}?${qs}` : path;
  const prehash = `${ts}${method}${requestPath}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const url = `https://www.okx.com${requestPath}`;
  const { status, json, text } = await exchangeGet(url, {
    "OK-ACCESS-KEY": creds.apiKey,
    "OK-ACCESS-SIGN": sign,
    "OK-ACCESS-TIMESTAMP": ts,
    "OK-ACCESS-PASSPHRASE": passphrase,
    "Content-Type": "application/json",
  });
  if (status >= 400) {
    throw new Error(`okx HTTP ${status}: ${text.slice(0, 200)}`);
  }
  const body = json as { code?: string; msg?: string; data?: unknown };
  if (body.code != null && body.code !== "0") {
    throw new Error(`okx code ${body.code}: ${body.msg ?? ""}`);
  }
  return body.data ?? json;
}

function normInstId(instId: string): string {
  // BTC-USDT → BTC/USDT
  const parts = instId.toUpperCase().split("-");
  if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return instId;
}

export async function fetchOkxFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const q: Record<string, string> = {
      instType: "SPOT",
      begin: String(fromMs),
      end: String(toMs),
      limit: "100",
    };
    if (after) q.after = after;
    const data = (await okxGet(
      creds,
      "/api/v5/trade/fills-history",
      q,
    )) as Array<Record<string, unknown>>;
    const list = Array.isArray(data) ? data : [];
    for (const r of list) {
      const symbol = normInstId(str(r.instId));
      const qty = num(r.fillSz);
      const price = num(r.fillPx);
      out.push({
        exchange: "okx",
        exchange_trade_id: str(r.tradeId ?? r.billId ?? r.ordId),
        order_id: str(r.ordId) || null,
        symbol,
        asset: assetFromSymbol(symbol),
        side: mapFillSide(r.side),
        price,
        qty,
        quote_qty: qty * price,
        fee: Math.abs(num(r.fee)),
        fee_asset: str(r.feeCcy) || null,
        is_maker: r.execType === "M" ? true : r.execType === "T" ? false : null,
        executed_at: msFromSecOrMs(r.ts ?? r.fillTime),
        raw: r,
      });
    }
    if (!list.length) break;
    const lastId = str(list[list.length - 1]?.billId ?? list[list.length - 1]?.tradeId);
    if (!lastId || lastId === after) break;
    after = lastId;
  }
  return out.filter((x) => x.exchange_trade_id);
}

export async function fetchOkxWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const data = (await okxGet(creds, "/api/v5/asset/withdrawal-history", {
    after: String(fromMs),
    before: String(toMs),
    limit: "100",
  })) as Array<Record<string, unknown>>;
  const list = Array.isArray(data) ? data : [];
  return list
    .map((r) => {
      const id = str(r.wdId ?? r.clientId);
      return {
        exchange: "okx" as const,
        exchange_withdraw_id: id,
        asset: str(r.ccy).toUpperCase(),
        amount: num(r.amt),
        fee: r.fee != null && r.fee !== "" ? num(r.fee) : null,
        fee_asset: str(r.feeCcy ?? r.ccy).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.txId) || null,
        to_address: str(r.to) || null,
        status: mapTransferStatus(r.state),
        created_at: msFromSecOrMs(r.ts),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchOkxDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const data = (await okxGet(creds, "/api/v5/asset/deposit-history", {
    after: String(fromMs),
    before: String(toMs),
    limit: "100",
  })) as Array<Record<string, unknown>>;
  const list = Array.isArray(data) ? data : [];
  return list
    .map((r) => {
      const id = str(r.depId) || `${str(r.txId)}:${str(r.ts)}`;
      return {
        exchange: "okx" as const,
        exchange_deposit_id: id,
        asset: str(r.ccy).toUpperCase(),
        amount: num(r.amt),
        fee: r.fee != null && r.fee !== "" ? num(r.fee) : null,
        fee_asset: str(r.ccy).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.txId) || null,
        to_address: str(r.to) || null,
        status: mapTransferStatus(r.state),
        created_at: msFromSecOrMs(r.ts),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}
