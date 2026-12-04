import { createHash, randomBytes } from "node:crypto";
import type { DepositLeg, FillLeg, WithdrawLeg } from "@cad/shared";
import type { Creds } from "../credentials.js";
import {
  assetFromSymbol,
  mapFillSide,
  mapTransferStatus,
  msFromSecOrMs,
  num,
  str,
} from "../normalize.js";

const BASE = "https://openapi.bitunix.com";

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function nonce32(): string {
  return randomBytes(16).toString("hex");
}

function authHeaders(
  creds: Creds,
  query: Record<string, string>,
  bodyStr: string,
): Record<string, string> {
  const nonce = nonce32();
  const timestamp = Date.now().toString();
  const queryParams = Object.keys(query)
    .sort()
    .map((k) => `${k}${query[k]}`)
    .join("");
  const digest = sha256Hex(
    nonce + timestamp + creds.apiKey + queryParams + bodyStr,
  );
  const sign = sha256Hex(digest + creds.apiSecret);
  return {
    "api-key": creds.apiKey,
    nonce,
    timestamp,
    sign,
    "Content-Type": "application/json",
  };
}

async function bitunixPost(
  creds: Creds,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const bodyStr = JSON.stringify(body);
  const headers = authHeaders(creds, {}, bodyStr);
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers,
    body: bodyStr,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { code?: string | number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new Error(`bitunix HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status >= 400 || String(json.code ?? "") !== "0") {
    throw new Error(
      `bitunix ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
    );
  }
  return json.data;
}

function normSymbol(sym: string): string {
  const s = sym.toUpperCase().replace(/[-_]/g, "");
  if (s.endsWith("USDT") && s.length > 4) {
    return `${s.slice(0, -4)}/USDT`;
  }
  return sym.includes("/") ? sym.toUpperCase() : s;
}

function toBitunixSym(compactOrNorm: string): string {
  return compactOrNorm.replace(/[_/\-]/g, "").toUpperCase();
}

/**
 * Bitunix order history requires a symbol. Poll configured symbols and merge.
 * Deal/trade list is per-orderId — history page is the practical fill source.
 */
export async function fetchBitunixFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
  symbols: string[],
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  const startTime = new Date(fromMs).toISOString();
  const endTime = new Date(toMs).toISOString();
  const uniq = [...new Set(symbols.map(toBitunixSym).filter(Boolean))].slice(
    0,
    40,
  );

  for (const symbol of uniq) {
    try {
      const data = (await bitunixPost(creds, "/api/spot/v1/order/history/page", {
        page: 1,
        pageSize: 100,
        startTime,
        endTime,
        status: "2", // filled
        symbol,
      })) as {
        data?: Array<Record<string, unknown>>;
        records?: Array<Record<string, unknown>>;
      } | Array<Record<string, unknown>> | null;

      const list = Array.isArray(data)
        ? data
        : (data?.data ?? data?.records ?? []);
      for (const r of list) {
        const status = String(r.status ?? "");
        if (status && status !== "2" && status !== "3" && status !== "7") {
          continue;
        }
        const sym = normSymbol(str(r.symbol) || symbol);
        const qty = num(r.dealVolume ?? r.dealAmount);
        const price = num(r.avgPrice ?? r.price);
        const sideNum = String(r.side ?? "");
        const side = mapFillSide(sideNum === "1" ? "sell" : "buy");
        const id = str(r.orderId);
        if (!id || !(qty > 0)) continue;
        out.push({
          exchange: "bitunix",
          exchange_trade_id: id,
          order_id: id,
          symbol: sym,
          asset: assetFromSymbol(sym),
          side,
          price,
          qty,
          quote_qty: qty * price,
          fee: Math.abs(num(r.fee)),
          fee_asset: str(r.feeCoin) || null,
          is_maker: null,
          executed_at: msFromSecOrMs(r.utime ?? r.ctime),
          raw: r,
        });
      }
    } catch (err) {
      // Skip missing pairs; don't fail the whole exchange poll.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not found|symbol|invalid/i.test(msg)) {
        console.warn(`[bitunix] fills ${symbol}: ${msg}`);
      }
    }
  }
  return out;
}

export async function fetchBitunixWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const data = (await bitunixPost(creds, "/api/spot/v1/withdraw_transfer/page", {
    type: "withdraw",
    startTime: fromMs,
    endTime: toMs,
    limit: 100,
  })) as Array<Record<string, unknown>> | null;
  const list = Array.isArray(data) ? data : [];
  return list
    .map((r) => {
      const id = str(r.id);
      return {
        exchange: "bitunix" as const,
        exchange_withdraw_id: id,
        asset: str(r.coin).toUpperCase(),
        amount: num(r.amount),
        fee: r.fee != null && r.fee !== "" ? num(r.fee) : null,
        fee_asset: str(r.feeCoin).toUpperCase() || null,
        chain: str(r.network) || null,
        txid: str(r.transactionHash) || null,
        to_address: str(r.toAddress ?? r.address) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.ctime),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchBitunixDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const data = (await bitunixPost(creds, "/api/spot/v1/deposit/page", {
    type: "deposit",
    startTime: fromMs,
    endTime: toMs,
    limit: 100,
  })) as Array<Record<string, unknown>> | null;
  const list = Array.isArray(data) ? data : [];
  return list
    .map((r) => {
      const id = str(r.id) || `${str(r.transactionHash)}:${str(r.ctime)}`;
      return {
        exchange: "bitunix" as const,
        exchange_deposit_id: id,
        asset: str(r.coin).toUpperCase(),
        amount: num(r.amount),
        fee: null,
        fee_asset: null,
        chain: str(r.network) || null,
        txid: str(r.transactionHash) || null,
        to_address: str(r.toAddress) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.ctime),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}
