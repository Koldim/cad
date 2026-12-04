import type { DepositLeg, FillLeg, WithdrawLeg } from "@cad/shared";
import type { Creds } from "../credentials.js";
import { hmacSha256 } from "../crypto.js";
import { exchangeGet } from "../http.js";
import {
  assetFromSymbol,
  bingxSymbol,
  compactSymbol,
  mapFillSide,
  mapTransferStatus,
  msFromSecOrMs,
  num,
  str,
} from "../normalize.js";

async function bingxGet(
  creds: Creds,
  path: string,
  params: Record<string, string>,
): Promise<unknown> {
  const withTs: Record<string, string> = {
    ...params,
    timestamp: Date.now().toString(),
  };
  const qs = Object.keys(withTs)
    .sort()
    .map((k) => `${k}=${withTs[k]}`)
    .join("&");
  const sign = hmacSha256(creds.apiSecret, qs);
  const url = `https://open-api.bingx.com${path}?${qs}&signature=${sign}`;
  const { status, json, text } = await exchangeGet(url, {
    "X-BX-APIKEY": creds.apiKey,
  });
  if (status >= 400) throw new Error(`bingx HTTP ${status}: ${text.slice(0, 200)}`);
  // Some v3 capital endpoints return bare arrays
  if (Array.isArray(json)) return json;
  const body = json as { code?: number; msg?: string; data?: unknown };
  if (body.code != null && body.code !== 0) {
    throw new Error(`bingx code ${body.code}: ${body.msg ?? ""}`);
  }
  return body.data ?? json;
}

export async function fetchBingxFills(
  creds: Creds,
  symbols: string[],
  fromMs: number,
  toMs: number,
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  // myTrades requires symbol — walk curated universe (rate-limit gently)
  for (const compact of symbols) {
    const symbolBx = bingxSymbol(compact);
    try {
      const data = (await bingxGet(creds, "/openApi/spot/v1/trade/myTrades", {
        symbol: symbolBx,
        startTime: String(fromMs),
        endTime: String(toMs),
        limit: "500",
      })) as { fills?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      const fills = Array.isArray(data) ? data : (data?.fills ?? []);
      for (const r of fills) {
        const symbol = compactSymbol(str(r.symbol) || compact);
        const qty = num(r.qty);
        const price = num(r.price);
        out.push({
          exchange: "bingx",
          exchange_trade_id: str(r.id),
          order_id: str(r.orderId) || null,
          symbol,
          asset: assetFromSymbol(symbol),
          side: mapFillSide(null, typeof r.isBuyer === "boolean" ? r.isBuyer : null),
          price,
          qty,
          quote_qty: num(r.quoteQty, qty * price),
          fee: num(r.commission),
          fee_asset: str(r.commissionAsset) || null,
          is_maker: typeof r.isMaker === "boolean" ? r.isMaker : null,
          executed_at: msFromSecOrMs(r.time),
          raw: r,
        });
      }
    } catch (err) {
      // Missing pair / no permission for symbol — skip
      const msg = err instanceof Error ? err.message : String(err);
      if (!/code\s*-1|invalid|not exist|symbol/i.test(msg)) {
        console.warn(`[outcome] bingx fills ${symbolBx}: ${msg}`);
      }
    }
    await sleep(120);
  }
  return out.filter((x) => x.exchange_trade_id);
}

export async function fetchBingxWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const list = (await bingxGet(creds, "/openApi/api/v3/capital/withdraw/history", {
    startTime: String(fromMs),
    endTime: String(toMs),
    limit: "1000",
  })) as Array<Record<string, unknown>>;
  if (!Array.isArray(list)) return [];
  return list
    .map((r) => {
      const id = str(r.id);
      return {
        exchange: "bingx" as const,
        exchange_withdraw_id: id,
        asset: str(r.coin).toUpperCase(),
        amount: num(r.amount),
        fee: r.transactionFee != null ? num(r.transactionFee) : null,
        fee_asset: str(r.coin).toUpperCase() || null,
        chain: str(r.network) || null,
        txid: str(r.txId) || null,
        to_address: str(r.address) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.applyTime ?? r.timestamp),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchBingxDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const list = (await bingxGet(creds, "/openApi/api/v3/capital/deposit/hisrec", {
    startTime: String(fromMs),
    endTime: String(toMs),
    limit: "1000",
  })) as Array<Record<string, unknown>>;
  if (!Array.isArray(list)) return [];
  return list
    .map((r) => {
      const id = str(r.id) || `${str(r.txId)}:${str(r.insertTime)}`;
      return {
        exchange: "bingx" as const,
        exchange_deposit_id: id,
        asset: str(r.coin).toUpperCase(),
        amount: num(r.amount),
        fee: null,
        fee_asset: null,
        chain: str(r.network) || null,
        txid: str(r.txId) || null,
        to_address: str(r.address) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.insertTime ?? r.successTime),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
