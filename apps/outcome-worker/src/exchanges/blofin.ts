import { createHmac, randomUUID } from "node:crypto";
import {
  fromBlofinSymbol,
  toBlofinSymbol,
  type DepositLeg,
  type FillLeg,
  type WithdrawLeg,
} from "@cad/shared";
import type { Creds } from "../credentials.js";
import {
  assetFromSymbol,
  mapFillSide,
  mapTransferStatus,
  msFromSecOrMs,
  num,
  str,
} from "../normalize.js";

const BASE = "https://openapi.blofin.com";

function requirePassphrase(creds: Creds): string {
  const p = creds.passphrase?.trim();
  if (!p) throw new Error("blofin: passphrase required");
  return p;
}

function sign(
  secret: string,
  pathWithQuery: string,
  method: string,
  timestamp: string,
  nonce: string,
  body: string,
): string {
  const prehash = `${pathWithQuery}${method}${timestamp}${nonce}${body}`;
  const hex = createHmac("sha256", secret).update(prehash).digest("hex");
  return Buffer.from(hex, "utf8").toString("base64");
}

function codeOk(code: unknown): boolean {
  return code === "0" || code === 0;
}

async function blofinGet(
  creds: Creds,
  path: string,
  query: Record<string, string> = {},
): Promise<unknown> {
  const passphrase = requirePassphrase(creds);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const qs = Object.keys(query)
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const requestPath = qs ? `${path}?${qs}` : path;
  const signature = sign(
    creds.apiSecret,
    requestPath,
    "GET",
    timestamp,
    nonce,
    "",
  );
  const res = await fetch(`${BASE}${requestPath}`, {
    headers: {
      "ACCESS-KEY": creds.apiKey,
      "ACCESS-SIGN": signature,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-NONCE": nonce,
      "ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { code?: string | number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new Error(`blofin HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status >= 400 || !codeOk(json.code)) {
    throw new Error(
      `blofin ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
    );
  }
  return json.data;
}

function listOf(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
  return [];
}

function mapDwStatus(raw: unknown): ReturnType<typeof mapTransferStatus> {
  const s = String(raw ?? "");
  // withdraw: 0 review, 2 fail, 3 success, 4 cancel, 6 kyt, 7 processing
  // deposit: 0 pending, 1 done, 2 failed, 3 kyt
  if (s === "3" || s === "1") return "success";
  if (s === "2" || s === "4") return "cancelled";
  if (s === "0" || s === "6" || s === "7") return "pending";
  return mapTransferStatus(raw);
}

export async function fetchBlofinFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
  symbols: string[],
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  const uniq = [
    ...new Set(symbols.map((s) => toBlofinSymbol(s)).filter(Boolean)),
  ].slice(0, 40);

  for (const instId of uniq) {
    try {
      const data = await blofinGet(creds, "/api/v1/spot/trade/fills-history", {
        instType: "SPOT",
        instId,
        begin: String(fromMs),
        end: String(toMs),
        limit: "100",
      });
      for (const r of listOf(data)) {
        const ts = msFromSecOrMs(r.ts);
        if (ts && (ts < fromMs || ts > toMs)) continue;
        const sym = fromBlofinSymbol(str(r.instId) || instId);
        const qty = num(r.fillSize);
        const price = num(r.fillPrice);
        const side = mapFillSide(str(r.side) || "buy");
        const id = str(r.tradeId) || `${str(r.orderId)}:${ts}:${qty}`;
        if (!id || !(qty > 0)) continue;
        out.push({
          exchange: "blofin",
          exchange_trade_id: id,
          order_id: str(r.orderId) || null,
          symbol: sym,
          asset: assetFromSymbol(sym),
          side,
          price,
          qty,
          quote_qty: qty * price,
          fee: Math.abs(num(r.fee)),
          fee_asset: str(r.feeCurrency).toUpperCase() || null,
          is_maker: false,
          executed_at: ts,
          raw: r,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not found|symbol|invalid|inst/i.test(msg)) {
        console.warn(`[blofin] fills ${instId}: ${msg}`);
      }
    }
  }
  return out;
}

export async function fetchBlofinWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  // before = newer than ts; after = earlier than ts → window (fromMs, toMs)
  const data = await blofinGet(creds, "/api/v1/asset/withdrawal-history", {
    before: String(fromMs),
    after: String(toMs),
    limit: "100",
  });
  return listOf(data)
    .map((r) => {
      const id = str(r.withdrawId);
      return {
        exchange: "blofin" as const,
        exchange_withdraw_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: r.fee != null && r.fee !== "" ? num(r.fee) : null,
        fee_asset: str(r.feeCurrency).toUpperCase() || null,
        chain: str(r.chain) || null,
        txid: str(r.txId) || null,
        to_address: str(r.address) || null,
        status: mapDwStatus(r.state),
        created_at: msFromSecOrMs(r.ts),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchBlofinDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const data = await blofinGet(creds, "/api/v1/asset/deposit-history", {
    before: String(fromMs),
    after: String(toMs),
    limit: "100",
  });
  return listOf(data)
    .map((r) => {
      const id = str(r.depositId) || `${str(r.txId)}:${str(r.ts)}`;
      return {
        exchange: "blofin" as const,
        exchange_deposit_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: null,
        fee_asset: null,
        chain: str(r.chain) || null,
        txid: str(r.txId) || null,
        to_address: str(r.address) || null,
        status: mapDwStatus(r.state),
        created_at: msFromSecOrMs(r.ts),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}
