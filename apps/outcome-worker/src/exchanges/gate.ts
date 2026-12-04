import { createHash } from "node:crypto";
import type { DepositLeg, FillLeg, WithdrawLeg } from "@cad/shared";
import type { Creds } from "../credentials.js";
import { hmacSha512 } from "../crypto.js";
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

async function gateGet(
  creds: Creds,
  path: string,
  query: Record<string, string>,
): Promise<unknown> {
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const ts = Math.floor(Date.now() / 1000).toString();
  const bodySha = createHash("sha512").update("").digest("hex");
  const signPayload = `GET\n${path}\n${qs}\n${bodySha}\n${ts}`;
  const sign = hmacSha512(creds.apiSecret, signPayload);
  const url = `https://api.gateio.ws${path}${qs ? `?${qs}` : ""}`;
  const { status, json, text } = await exchangeGet(url, {
    KEY: creds.apiKey,
    Timestamp: ts,
    SIGN: sign,
  });
  if (status >= 400) throw new Error(`gate HTTP ${status}: ${text.slice(0, 200)}`);
  return json;
}

export async function fetchGateFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  const fromSec = Math.floor(fromMs / 1000);
  const toSec = Math.floor(toMs / 1000);
  for (let page = 1; page <= 20; page++) {
    const list = (await gateGet(creds, "/api/v4/spot/my_trades", {
      from: String(fromSec),
      to: String(toSec),
      limit: "100",
      page: String(page),
    })) as Array<Record<string, unknown>>;
    if (!Array.isArray(list) || !list.length) break;
    for (const r of list) {
      const pair = str(r.currency_pair);
      const symbol = compactSymbol(pair);
      const qty = num(r.amount);
      const price = num(r.price);
      out.push({
        exchange: "gate",
        exchange_trade_id: str(r.id),
        order_id: str(r.order_id) || null,
        symbol,
        asset: assetFromSymbol(symbol),
        side: mapFillSide(r.side),
        price,
        qty,
        quote_qty: num(r.deal, qty * price),
        fee: num(r.fee),
        fee_asset: str(r.fee_currency) || null,
        is_maker: r.role != null ? str(r.role).toLowerCase() === "maker" : null,
        executed_at: msFromSecOrMs(r.create_time_ms ?? r.create_time),
        raw: r,
      });
    }
    if (list.length < 100) break;
  }
  return out.filter((x) => x.exchange_trade_id);
}

export async function fetchGateWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const out: Omit<WithdrawLeg, "id">[] = [];
  const fromSec = Math.floor(fromMs / 1000);
  const toSec = Math.floor(toMs / 1000);
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const list = (await gateGet(creds, "/api/v4/wallet/withdrawals", {
      from: String(fromSec),
      to: String(toSec),
      limit: "100",
      offset: String(offset),
    })) as Array<Record<string, unknown>>;
    if (!Array.isArray(list) || !list.length) break;
    for (const r of list) {
      const id = str(r.id);
      if (!id) continue;
      out.push({
        exchange: "gate",
        exchange_withdraw_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: r.fee != null ? num(r.fee) : null,
        fee_asset: str(r.currency).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.txid) || null,
        to_address: str(r.address) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.timestamp),
        updated_at: null,
        raw: r,
      });
    }
    offset += list.length;
    if (list.length < 100) break;
  }
  return out;
}

export async function fetchGateDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const out: Omit<DepositLeg, "id">[] = [];
  const fromSec = Math.floor(fromMs / 1000);
  const toSec = Math.floor(toMs / 1000);
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const list = (await gateGet(creds, "/api/v4/wallet/deposits", {
      from: String(fromSec),
      to: String(toSec),
      limit: "100",
      offset: String(offset),
    })) as Array<Record<string, unknown>>;
    if (!Array.isArray(list) || !list.length) break;
    for (const r of list) {
      const id = str(r.id) || `${str(r.txid)}:${str(r.timestamp)}`;
      if (!id) continue;
      out.push({
        exchange: "gate",
        exchange_deposit_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: null,
        fee_asset: null,
        chain: str(r.chain) || null,
        txid: str(r.txid) || null,
        to_address: str(r.address) || null,
        status: mapTransferStatus(r.status),
        created_at: msFromSecOrMs(r.timestamp),
        updated_at: null,
        raw: r,
      });
    }
    offset += list.length;
    if (list.length < 100) break;
  }
  return out;
}
