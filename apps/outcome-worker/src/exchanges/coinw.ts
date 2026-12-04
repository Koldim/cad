import { createHash } from "node:crypto";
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

const BASE = "https://api.coinw.com";
const PRIVATE = "/api/v1/private?command=";

function md5Upper(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex").toUpperCase();
}

function signParams(
  apiKey: string,
  secretKey: string,
  params: Record<string, string>,
): { sign: string; withKey: Record<string, string> } {
  const withKey: Record<string, string> = { ...params, api_key: apiKey };
  const sorted = Object.keys(withKey).sort();
  const body =
    sorted.map((k) => `${k}=${withKey[k]}`).join("&") +
    `&secret_key=${secretKey}`;
  return { sign: md5Upper(body), withKey };
}

async function coinwPrivate(
  creds: Creds,
  command: string,
  params: Record<string, string> = {},
): Promise<unknown> {
  const { sign, withKey } = signParams(creds.apiKey, creds.apiSecret, params);
  const qs = Object.keys(withKey)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(withKey[k]!)}`)
    .join("&");
  const url = `${BASE}${PRIVATE}${encodeURIComponent(command)}&sign=${sign}&${qs}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "",
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: {
    code?: string | number;
    msg?: string;
    success?: boolean;
    data?: unknown;
  };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new Error(`coinw HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const ok =
    (String(json.code ?? "") === "200" || json.success === true) &&
    res.ok;
  if (!ok) {
    throw new Error(
      `coinw ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
    );
  }
  return json.data;
}

function toCoinwSym(compactOrNorm: string): string {
  const s = compactOrNorm.trim().toUpperCase().replace(/-/g, "_");
  if (s.includes("/")) {
    const [b, q] = s.split("/");
    return `${b}_${q}`;
  }
  if (s.includes("_")) return s;
  for (const q of ["USDT", "USDC", "BTC", "ETH"]) {
    if (s.endsWith(q) && s.length > q.length) {
      return `${s.slice(0, -q.length)}_${q}`;
    }
  }
  return s;
}

function normSymbol(sym: string): string {
  const s = sym.toUpperCase().replace(/-/g, "_");
  if (s.includes("/")) return s;
  if (s.includes("_")) {
    const [b, q] = s.split("_");
    return `${b}/${q}`;
  }
  return sym;
}

/**
 * Prefer getUserTrades per symbol; falls back to returnUTradeHistory shape.
 */
export async function fetchCoinwFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
  symbols: string[],
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  const uniq = [...new Set(symbols.map(toCoinwSym).filter(Boolean))].slice(
    0,
    40,
  );

  for (const symbol of uniq) {
    try {
      let data: unknown;
      try {
        data = await coinwPrivate(creds, "getUserTrades", {
          symbol,
          startAt: String(fromMs),
          endAt: String(toMs),
          limit: "100",
        });
      } catch {
        data = await coinwPrivate(creds, "returnUTradeHistory", {
          currencyPair: symbol,
        });
      }

      const list: Array<Record<string, unknown>> = Array.isArray(data)
        ? (data as Array<Record<string, unknown>>)
        : data &&
            typeof data === "object" &&
            Array.isArray((data as { items?: unknown }).items)
          ? ((data as { items: Array<Record<string, unknown>> }).items)
          : data &&
              typeof data === "object" &&
              Array.isArray((data as { data?: unknown }).data)
            ? ((data as { data: Array<Record<string, unknown>> }).data)
            : [];

      for (const r of list) {
        const ts = msFromSecOrMs(r.time ?? r.date ?? r.createTime ?? r.ts);
        if (ts && (ts < fromMs || ts > toMs)) continue;
        const sym = normSymbol(str(r.currencyPair ?? r.symbol) || symbol);
        const qty = num(r.amount ?? r.qty ?? r.size);
        const price = num(r.rate ?? r.price);
        const side = mapFillSide(str(r.type ?? r.side) || "buy");
        const id =
          str(r.tradeID ?? r.tradeId ?? r.id) ||
          `${str(r.orderNumber)}:${ts}:${qty}`;
        if (!id || !(qty > 0)) continue;
        out.push({
          exchange: "coinw",
          exchange_trade_id: id,
          order_id: str(r.orderNumber ?? r.orderId) || null,
          symbol: sym,
          asset: assetFromSymbol(sym),
          side,
          price,
          qty,
          quote_qty: qty * price,
          fee: Math.abs(num(r.fee)),
          fee_asset: str(r.feeCurrency ?? r.feeCoin) || null,
          is_maker: null,
          executed_at: ts,
          raw: r,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not found|symbol|invalid/i.test(msg)) {
        console.warn(`[coinw] fills ${symbol}: ${msg}`);
      }
    }
  }
  return out;
}

function mapDwStatus(raw: unknown): ReturnType<typeof mapTransferStatus> {
  const n = Number(raw);
  // CoinW: 1 waiting, 3 success, 4 cancelled
  if (n === 3) return "success";
  if (n === 4) return "cancelled";
  if (n === 1) return "pending";
  return mapTransferStatus(raw);
}

async function fetchDw(
  creds: Creds,
  fromMs: number,
  toMs: number,
  sideWant: 1 | 2,
): Promise<Array<Record<string, unknown>>> {
  // Max 20 symbols; cover common transfer assets for CAD.
  const symbols = [
    "USDT",
    "BTC",
    "ETH",
    "USDC",
    "SOL",
    "TRX",
    "BNB",
    "XRP",
    "DOGE",
    "TON",
  ].join(",");
  const data = (await coinwPrivate(creds, "returnDepositsWithdrawals", {
    symbol: symbols,
  })) as Array<Record<string, unknown>> | null;
  const list = Array.isArray(data) ? data : [];
  return list.filter((r) => {
    const side = Number(r.side ?? 0);
    if (side && side !== sideWant) return false;
    const ts = msFromSecOrMs(r.time ?? r.date);
    if (ts && (ts < fromMs || ts > toMs)) return false;
    return true;
  });
}

export async function fetchCoinwWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const list = await fetchDw(creds, fromMs, toMs, 2);
  return list
    .map((r) => {
      const id = str(r.depositNumber);
      return {
        exchange: "coinw" as const,
        exchange_withdraw_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: null,
        fee_asset: null,
        chain: str(r.chain) || null,
        txid: str(r.txid) || null,
        to_address: str(r.toAddress ?? r.address) || null,
        status: mapDwStatus(r.status),
        created_at: msFromSecOrMs(r.time),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchCoinwDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const list = await fetchDw(creds, fromMs, toMs, 1);
  return list
    .map((r) => {
      const id = str(r.depositNumber) || `${str(r.txid)}:${str(r.time)}`;
      return {
        exchange: "coinw" as const,
        exchange_deposit_id: id,
        asset: str(r.currency).toUpperCase(),
        amount: num(r.amount),
        fee: null,
        fee_asset: null,
        chain: str(r.chain) || null,
        txid: str(r.txid) || null,
        to_address: str(r.address) || null,
        status: mapDwStatus(r.status),
        created_at: msFromSecOrMs(r.time),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}
