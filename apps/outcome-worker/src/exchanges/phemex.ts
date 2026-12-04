import { createHmac } from "node:crypto";
import {
  fromPhemexSymbol,
  toPhemexSymbol,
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

const BASE = "https://api.phemex.com";

function decodeApiSecret(secret: string): Buffer {
  const raw = secret.trim();
  try {
    const buf = Buffer.from(raw, "base64url");
    if (buf.length >= 16) return buf;
  } catch {
    /* fall through */
  }
  try {
    const buf = Buffer.from(raw, "base64");
    if (buf.length >= 16) return buf;
  } catch {
    /* fall through */
  }
  return Buffer.from(raw, "utf8");
}

function sign(
  secret: string,
  path: string,
  query: string,
  expiry: string,
  body: string,
): string {
  return createHmac("sha256", decodeApiSecret(secret))
    .update(`${path}${query}${expiry}${body}`)
    .digest("hex");
}

async function phemexRequest(
  creds: Creds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
): Promise<unknown> {
  const qs = Object.keys(query)
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const expiry = String(Math.floor(Date.now() / 1000) + 60);
  const signature = sign(creds.apiSecret, path, qs, expiry, "");
  const urlQs = Object.keys(query)
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`,
    )
    .join("&");
  const url = urlQs ? `${BASE}${path}?${urlQs}` : `${BASE}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      "x-phemex-access-token": creds.apiKey,
      "x-phemex-request-expiry": expiry,
      "x-phemex-request-signature": signature,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { code?: number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new Error(`phemex HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new Error(
      `phemex ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
    );
  }
  return json.data;
}

type ProductMeta = {
  priceScale: number;
  baseScale: number;
  quoteScale: number;
};

let productCache: {
  at: number;
  bySym: Map<string, ProductMeta>;
  valueScale: Map<string, number>;
} | null = null;

async function loadScales(): Promise<{
  bySym: Map<string, ProductMeta>;
  valueScale: Map<string, number>;
}> {
  if (productCache && Date.now() - productCache.at < 300_000) {
    return productCache;
  }
  const res = await fetch(`${BASE}/public/products`, {
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as {
    data?: {
      products?: Array<{
        symbol?: string;
        type?: string;
        status?: string;
        priceScale?: number;
        baseCurrency?: string;
        quoteCurrency?: string;
      }>;
      currencies?: Array<{ currency?: string; valueScale?: number }>;
    };
  };
  const valueScale = new Map<string, number>();
  for (const c of json.data?.currencies ?? []) {
    const cur = String(c.currency ?? "").toUpperCase();
    if (cur) valueScale.set(cur, Number(c.valueScale ?? 8));
  }
  const bySym = new Map<string, ProductMeta>();
  for (const p of json.data?.products ?? []) {
    if (p.type !== "Spot" || p.status !== "Listed") continue;
    const sym = String(p.symbol ?? "");
    if (!sym) continue;
    const base = String(p.baseCurrency ?? "").toUpperCase();
    const quote = String(p.quoteCurrency ?? "USDT").toUpperCase();
    bySym.set(sym, {
      priceScale: Number(p.priceScale ?? 8),
      baseScale: valueScale.get(base) ?? 8,
      quoteScale: valueScale.get(quote) ?? 8,
    });
  }
  productCache = { at: Date.now(), bySym, valueScale };
  return productCache;
}

function fromEv(ev: number, scale: number): number {
  return Number(ev) / 10 ** scale;
}

function fromEp(ep: number, scale: number): number {
  return Number(ep) / 10 ** scale;
}

export async function fetchPhemexFills(
  creds: Creds,
  fromMs: number,
  toMs: number,
  symbols: string[],
): Promise<Omit<FillLeg, "id">[]> {
  const out: Omit<FillLeg, "id">[] = [];
  const { bySym } = await loadScales();
  const uniq = [
    ...new Set(symbols.map((s) => toPhemexSymbol(s)).filter(Boolean)),
  ].slice(0, 40);

  for (const symbol of uniq) {
    try {
      const scales = bySym.get(symbol) ?? {
        priceScale: 8,
        baseScale: 8,
        quoteScale: 8,
      };
      const data = await phemexRequest(
        creds,
        "GET",
        "/api-data/spots/trades",
        {
          symbol,
          start: String(fromMs),
          end: String(toMs),
          limit: "200",
          offset: "0",
        },
      );
      const list: Array<Record<string, unknown>> = Array.isArray(data)
        ? (data as Array<Record<string, unknown>>)
        : data &&
            typeof data === "object" &&
            Array.isArray((data as { rows?: unknown }).rows)
          ? ((data as { rows: Array<Record<string, unknown>> }).rows)
          : [];

      for (const r of list) {
        const ts = msFromSecOrMs(
          r.transactTimeNs
            ? Number(r.transactTimeNs) / 1e6
            : (r.createTime ?? r.transactTime ?? r.ts),
        );
        if (ts && (ts < fromMs || ts > toMs)) continue;
        const sym = fromPhemexSymbol(str(r.symbol) || symbol);
        const qty = fromEv(
          num(r.execBaseQtyEv ?? r.baseQtyEv),
          scales.baseScale,
        );
        const price = fromEp(
          num(r.execPriceEp ?? r.priceEp ?? r.avgPriceEp),
          scales.priceScale,
        );
        const side = mapFillSide(str(r.side) || "Buy");
        const id =
          str(r.execId ?? r.execID ?? r.id) ||
          `${str(r.orderID)}:${ts}:${qty}`;
        if (!id || !(qty > 0)) continue;
        const fee = fromEv(num(r.execFeeEv ?? r.feeEv), scales.quoteScale);
        out.push({
          exchange: "phemex",
          exchange_trade_id: id,
          order_id: str(r.orderID) || null,
          symbol: sym,
          asset: assetFromSymbol(sym),
          side,
          price,
          qty,
          quote_qty: qty * price,
          fee: Math.abs(fee),
          fee_asset: str(r.feeCurrency) || null,
          is_maker: null,
          executed_at: ts,
          raw: r,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not found|symbol|invalid/i.test(msg)) {
        console.warn(`[phemex] fills ${symbol}: ${msg}`);
      }
    }
  }
  return out;
}

function mapDwStatus(raw: unknown): ReturnType<typeof mapTransferStatus> {
  const u = String(raw ?? "").toLowerCase();
  if (u === "success" || u === "succeed") return "success";
  if (
    u === "rejected" ||
    u === "cancelled" ||
    u === "canceled" ||
    u === "expired" ||
    u.includes("failed")
  ) {
    return "cancelled";
  }
  if (u.includes("pending") || u.includes("security") || u.includes("review")) {
    return "pending";
  }
  return mapTransferStatus(raw);
}

async function fetchList(
  creds: Creds,
  path: string,
  fromMs: number,
  toMs: number,
): Promise<Array<Record<string, unknown>>> {
  const currencies = [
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
  ];
  const out: Array<Record<string, unknown>> = [];
  for (const currency of currencies) {
    try {
      const data = await phemexRequest(creds, "GET", path, {
        currency,
        offset: "0",
        limit: "100",
      });
      const list: Array<Record<string, unknown>> = Array.isArray(data)
        ? (data as Array<Record<string, unknown>>)
        : data &&
            typeof data === "object" &&
            Array.isArray((data as { rows?: unknown }).rows)
          ? ((data as { rows: Array<Record<string, unknown>> }).rows)
          : [];
      for (const r of list) {
        const ts = msFromSecOrMs(
          r.createdAt ?? r.submitedAt ?? r.createTime ?? r.time,
        );
        if (ts && (ts < fromMs || ts > toMs)) continue;
        out.push(r);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not found|currency|invalid/i.test(msg)) {
        console.warn(`[phemex] ${path} ${currency}: ${msg}`);
      }
    }
  }
  return out;
}

export async function fetchPhemexWithdrawals(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<WithdrawLeg, "id">[]> {
  const { valueScale } = await loadScales();
  const list = await fetchList(
    creds,
    "/exchange/wallets/withdrawList",
    fromMs,
    toMs,
  );
  return list
    .map((r) => {
      const ccy = str(r.currency).toUpperCase();
      const scale = valueScale.get(ccy) ?? 8;
      const amount =
        r.amountRv != null
          ? num(r.amountRv)
          : fromEv(num(r.amountEv), scale);
      const fee =
        r.feeRv != null ? num(r.feeRv) : fromEv(num(r.feeEv), scale);
      const id = str(r.id ?? r.withdrawId);
      return {
        exchange: "phemex" as const,
        exchange_withdraw_id: id,
        asset: ccy,
        amount,
        fee: Number.isFinite(fee) ? fee : null,
        fee_asset: ccy || null,
        chain: str(r.chainName) || null,
        txid: str(r.txHash) || null,
        to_address: str(r.address) || null,
        status: mapDwStatus(r.status ?? r.withdrawStatus),
        created_at: msFromSecOrMs(r.createdAt ?? r.submitedAt),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_withdraw_id);
}

export async function fetchPhemexDeposits(
  creds: Creds,
  fromMs: number,
  toMs: number,
): Promise<Omit<DepositLeg, "id">[]> {
  const { valueScale } = await loadScales();
  const list = await fetchList(
    creds,
    "/exchange/wallets/depositList",
    fromMs,
    toMs,
  );
  return list
    .map((r) => {
      const ccy = str(r.currency).toUpperCase();
      const scale = valueScale.get(ccy) ?? 8;
      const amount =
        r.amountRv != null
          ? num(r.amountRv)
          : fromEv(num(r.amountEv), scale);
      const id = str(r.id ?? r.txHash) || `${str(r.txHash)}:${str(r.createdAt)}`;
      return {
        exchange: "phemex" as const,
        exchange_deposit_id: id,
        asset: ccy,
        amount,
        fee: null,
        fee_asset: null,
        chain: str(r.chainName) || null,
        txid: str(r.txHash) || null,
        to_address: str(r.address) || null,
        status: mapDwStatus(r.status),
        created_at: msFromSecOrMs(r.createdAt),
        updated_at: null,
        raw: r,
      };
    })
    .filter((x) => x.exchange_deposit_id);
}
