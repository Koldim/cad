import type { DepositLeg, FillLeg, WithdrawLeg } from "@cad/shared";
import type { Creds } from "../credentials.js";
import { hmacSha256 } from "../crypto.js";
import { exchangeGet } from "../http.js";
import {
  assetFromSymbol,
  compactSymbol,
  mapFillSide,
  mapTransferStatus,
  msFromSecOrMs,
  num,
  str,
} from "../normalize.js";

async function bybitGet(
  creds: Creds,
  path: string,
  query: Record<string, string>,
): Promise<unknown> {
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const ts = Date.now().toString();
  const recv = "5000";
  const prehash = `${ts}${creds.apiKey}${recv}${qs}`;
  const sign = hmacSha256(creds.apiSecret, prehash);
  const url = `https://api.bybit.com${path}${qs ? `?${qs}` : ""}`;
  const { status, json, text } = await exchangeGet(url, {
    "X-BAPI-API-KEY": creds.apiKey,
    "X-BAPI-TIMESTAMP": ts,
    "X-BAPI-RECV-WINDOW": recv,
    "X-BAPI-SIGN": sign,
  });
  if (status >= 400) throw new Error(`bybit HTTP ${status}: ${text.slice(0, 200)}`);
  const body = json as { retCode?: number; retMsg?: string; result?: unknown };
  if (body.retCode !== 0) {
    throw new Error(`bybit retCode ${body.retCode}: ${body.retMsg ?? ""}`);
  }
  return body.result;
}

export async function fetchBybitFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const q: Record<string, string> = {
      category: "spot",
      startTime: String(fromMs),
      endTime: String(toMs),
      limit: "100",
    };
    if (cursor) q.cursor = cursor;
    const result = (await bybitGet(creds, "/v5/execution/list", q)) as {
      list?: Array<Record<string, unknown>>;
      nextPageCursor?: string;
    };
    const list = result?.list ?? [];
    for (const r of list) {
      const symbol = compactSymbol(str(r.symbol));
      const qty = num(r.execQty);
      const price = num(r.execPrice);
      const quote = num(r.execValue, qty * price);
      out.push({
        exchange: "bybit",
        exchange_trade_id: str(r.execId),
        order_id: str(r.orderId) || null,
        symbol,
        asset: assetFromSymbol(symbol),
        side: mapFillSide(r.side),
        price,
        qty,
        quote_qty: quote,
        fee: num(r.execFee),
        fee_asset: str(r.feeCurrency) || null,
        is_maker: typeof r.isMaker === "boolean" ? r.isMaker : null,
        executed_at: msFromSecOrMs(r.execTime),
        raw: r,
      });
    }
    cursor = result?.nextPageCursor ?? "";
    if (!cursor || !list.length) break;
  }
  return out.filter((x) => x.exchange_trade_id);
}

export async function fetchBybitWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const out: Omit<WithdrawLeg, "id">[] = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const q: Record<string, string> = {
      startTime: String(fromMs),
      endTime: String(toMs),
      limit: "50",
      withdrawType: "2",
    };
    if (cursor) q.cursor = cursor;
    const result = (await bybitGet(
      creds,
      "/v5/asset/withdraw/query-record",
      q,
    )) as {
      rows?: Array<Record<string, unknown>>;
      nextPageCursor?: string;
    };
    const rows = result?.rows ?? [];
    for (const r of rows) {
      const id = str(r.withdrawId);
      if (!id) continue;
      out.push({
        exchange: "bybit",
        exchange_withdraw_id: id,
        asset: str(r.coin).toUpperCase(),
        amount: num(r.amount),
        fee: r.withdrawFee != null && r.withdrawFee !== "" ? num(r.withdrawFee) : null,
        fee_asset: str(r.coin).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.txID) || null,
        to_address: str(r.toAddress) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.createTime),
        updated_at: r.updateTime ? msFromSecOrMs(r.updateTime) : null,
        raw: r,
      });
    }
    cursor = result?.nextPageCursor ?? "";
    if (!cursor || !rows.length) break;
  }
  return out;
}

export async function fetchBybitDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const out: Omit<DepositLeg, "id">[] = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const q: Record<string, string> = {
      startTime: String(fromMs),
      endTime: String(toMs),
      limit: "50",
    };
    if (cursor) q.cursor = cursor;
    const result = (await bybitGet(
      creds,
      "/v5/asset/deposit/query-record",
      q,
    )) as {
      rows?: Array<Record<string, unknown>>;
      nextPageCursor?: string;
    };
    const rows = result?.rows ?? [];
    for (const r of rows) {
      const id = str(r.id) || str(r.txID);
      if (!id) continue;
      out.push({
        exchange: "bybit",
        exchange_deposit_id: id,
        asset: str(r.coin).toUpperCase(),
        amount: num(r.amount),
        fee: r.depositFee != null && r.depositFee !== "" ? num(r.depositFee) : null,
        fee_asset: str(r.coin).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.txID) || null,
        to_address: str(r.toAddress) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.successAt ?? r.createTime),
        updated_at: null,
        raw: r,
      });
    }
    cursor = result?.nextPageCursor ?? "";
    if (!cursor || !rows.length) break;
  }
  return out;
}
