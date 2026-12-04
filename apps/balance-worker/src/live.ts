import type { ExchangeId } from "@cad/shared";
import type { Creds } from "./credentials.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { hmacSha256, hmacSha512 } from "./crypto.js";
import type { RawBalance } from "./enrich.js";

/**
 * Live REST balance pollers. Never call withdraw endpoints.
 * On any failure the caller falls back to mock for that exchange.
 */

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

function requirePassphrase(creds: Creds, exchange: string): string {
  const p = creds.passphrase?.trim();
  if (!p) throw new Error(`${exchange}: passphrase required`);
  return p;
}

export async function fetchLiveBalances(
  exchange: ExchangeId,
  creds: Creds,
): Promise<RawBalance[]> {
  switch (exchange) {
    case "bybit":
      return fetchBybit(creds);
    case "gate":
      return fetchGate(creds);
    case "bingx":
      return fetchBingx(creds);
    case "okx":
      return fetchOkx(creds);
    case "kucoin":
      return fetchKucoin(creds);
    case "bitunix":
      return fetchBitunix(creds);
    case "coinw":
      return fetchCoinw(creds);
    case "phemex":
      return fetchPhemex(creds);
    case "xt":
      return fetchXt(creds);
    case "blofin":
      return fetchBlofin(creds);
  }
}

function bybitHeaders(
  creds: Creds,
  ts: string,
  sign: string,
): Record<string, string> {
  return {
    "X-BAPI-API-KEY": creds.apiKey,
    "X-BAPI-TIMESTAMP": ts,
    "X-BAPI-RECV-WINDOW": "5000",
    "X-BAPI-SIGN": sign,
  };
}

function mergeRawBalances(parts: RawBalance[][]): RawBalance[] {
  const byAsset = new Map<string, { free: number; locked: number }>();
  for (const part of parts) {
    for (const r of part) {
      const cur = byAsset.get(r.asset) ?? { free: 0, locked: 0 };
      cur.free += r.free;
      cur.locked += r.locked;
      byAsset.set(r.asset, cur);
    }
  }
  return [...byAsset.entries()]
    .map(([asset, v]) => ({ asset, free: v.free, locked: v.locked }))
    .filter((r) => r.free + r.locked > 0);
}

/** UNIFIED trading wallet + FUND (P2P/deposit often lands here). */
async function fetchBybit(creds: Creds): Promise<RawBalance[]> {
  const [unified, fund] = await Promise.all([
    fetchBybitUnified(creds),
    fetchBybitFund(creds),
  ]);
  return mergeRawBalances([unified, fund]);
}

async function fetchBybitUnified(creds: Creds): Promise<RawBalance[]> {
  const ts = Date.now().toString();
  const query = "accountType=UNIFIED";
  const prehash = `${ts}${creds.apiKey}5000${query}`;
  const sign = hmacSha256(creds.apiSecret, prehash);
  const res = await fetch(
    `https://api.bybit.com/v5/account/wallet-balance?${query}`,
    {
      headers: bybitHeaders(creds, ts, sign),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) throw new Error(`bybit HTTP ${res.status}`);
  const json = (await res.json()) as {
    retCode?: number;
    result?: {
      list?: Array<{
        coin?: Array<{
          coin?: string;
          walletBalance?: string;
          locked?: string;
          free?: string;
        }>;
      }>;
    };
  };
  if (json.retCode !== 0) throw new Error(`bybit retCode ${json.retCode}`);
  const coins = json.result?.list?.[0]?.coin ?? [];
  return coins
    .map((c) => {
      const total = Number(c.walletBalance ?? 0);
      const locked = Number(c.locked ?? 0);
      const free = c.free != null ? Number(c.free) : Math.max(0, total - locked);
      return {
        asset: (c.coin ?? "").toUpperCase(),
        free,
        locked,
      };
    })
    .filter((r) => r.asset && r.free + r.locked > 0);
}

async function fetchBybitFund(creds: Creds): Promise<RawBalance[]> {
  const ts = Date.now().toString();
  const query = "accountType=FUND";
  const prehash = `${ts}${creds.apiKey}5000${query}`;
  const sign = hmacSha256(creds.apiSecret, prehash);
  const res = await fetch(
    `https://api.bybit.com/v5/asset/transfer/query-account-coins-balance?${query}`,
    {
      headers: bybitHeaders(creds, ts, sign),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) throw new Error(`bybit fund HTTP ${res.status}`);
  const json = (await res.json()) as {
    retCode?: number;
    result?: {
      balance?: Array<{
        coin?: string;
        walletBalance?: string;
        transferBalance?: string;
      }>;
    };
  };
  if (json.retCode !== 0) throw new Error(`bybit fund retCode ${json.retCode}`);
  return (json.result?.balance ?? [])
    .map((c) => {
      const wallet = Number(c.walletBalance ?? 0);
      const transferable = Number(c.transferBalance ?? wallet);
      const free = Math.max(0, transferable);
      const locked = Math.max(0, wallet - free);
      return {
        asset: (c.coin ?? "").toUpperCase(),
        free,
        locked,
      };
    })
    .filter((r) => r.asset && r.free + r.locked > 0);
}

async function fetchGate(creds: Creds): Promise<RawBalance[]> {
  const ts = Math.floor(Date.now() / 1000).toString();
  const method = "GET";
  const path = "/api/v4/spot/accounts";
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
  if (!res.ok) throw new Error(`gate HTTP ${res.status}`);
  const json = (await res.json()) as Array<{
    currency?: string;
    available?: string;
    locked?: string;
  }>;
  return json
    .map((r) => ({
      asset: (r.currency ?? "").toUpperCase(),
      free: Number(r.available ?? 0),
      locked: Number(r.locked ?? 0),
    }))
    .filter((r) => r.asset && r.free + r.locked > 0);
}

type BingxBalanceRow = {
  asset?: string;
  free?: string;
  locked?: string;
};

/**
 * Spot + Fund after BingX spot-account split (2025).
 * Spendable cash for AP/sizing = Spot USDT only (Fund USDT → locked on USDT row
 * so equity still counts it, but free_usdt cash gates do not).
 * Other fund assets still merge for deposit-credit visibility.
 */
async function fetchBingx(creds: Creds): Promise<RawBalance[]> {
  const spot = await fetchBingxWallet(
    creds,
    "/openApi/spot/v1/account/balance",
    "spot",
  );
  let fund: RawBalance[] = [];
  try {
    fund = await fetchBingxWallet(
      creds,
      "/openApi/fund/v1/account/balance",
      "fund",
    );
  } catch {
    // Fund needs Universal Transfer permission; spot-only is still valid.
  }
  const spotUsdt = spot.find((r) => r.asset === "USDT") ?? {
    asset: "USDT",
    free: 0,
    locked: 0,
  };
  const fundUsdt = fund.find((r) => r.asset === "USDT");
  const others = mergeRawBalances([
    spot.filter((r) => r.asset !== "USDT"),
    fund.filter((r) => r.asset !== "USDT"),
  ]);
  const usdtLocked =
    (spotUsdt.locked || 0) +
    (fundUsdt ? fundUsdt.free + fundUsdt.locked : 0);
  const usdtRow: RawBalance = {
    asset: "USDT",
    free: spotUsdt.free || 0,
    locked: usdtLocked,
  };
  return [...others, usdtRow].filter((r) => r.free + r.locked > 0);
}

async function fetchBingxWallet(
  creds: Creds,
  path: string,
  label: "spot" | "fund",
): Promise<RawBalance[]> {
  const ts = Date.now().toString();
  const params = `timestamp=${ts}`;
  const sign = hmacSha256(creds.apiSecret, params);
  const res = await fetch(
    `https://open-api.bingx.com${path}?${params}&signature=${sign}`,
    {
      headers: { "X-BX-APIKEY": creds.apiKey },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) throw new Error(`bingx ${label} HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: number;
    data?: {
      balances?: BingxBalanceRow[];
      assets?: BingxBalanceRow[];
      balance?: BingxBalanceRow | BingxBalanceRow[];
    };
  };
  if (json.code != null && json.code !== 0) {
    throw new Error(`bingx ${label} code ${json.code}`);
  }
  const data = json.data ?? {};
  const rows: BingxBalanceRow[] = [];
  if (Array.isArray(data.balances)) rows.push(...data.balances);
  if (Array.isArray(data.assets)) rows.push(...data.assets);
  if (Array.isArray(data.balance)) rows.push(...data.balance);
  else if (data.balance && typeof data.balance === "object") {
    rows.push(data.balance);
  }
  return rows
    .map((b) => ({
      asset: (b.asset ?? "").toUpperCase(),
      free: Number(b.free ?? 0),
      locked: Number(b.locked ?? 0),
    }))
    .filter((r) => r.asset && r.free + r.locked > 0);
}

async function fetchOkx(creds: Creds): Promise<RawBalance[]> {
  const passphrase = requirePassphrase(creds, "okx");
  const ts = new Date().toISOString();
  const method = "GET";
  const path = "/api/v5/account/balance";
  const prehash = `${ts}${method}${path}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const res = await fetch(`https://www.okx.com${path}`, {
    headers: {
      "OK-ACCESS-KEY": creds.apiKey,
      "OK-ACCESS-SIGN": sign,
      "OK-ACCESS-TIMESTAMP": ts,
      "OK-ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`okx HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: string;
    data?: Array<{
      details?: Array<{
        ccy?: string;
        availBal?: string;
        frozenBal?: string;
        cashBal?: string;
      }>;
    }>;
  };
  if (json.code != null && json.code !== "0") {
    throw new Error(`okx code ${json.code}`);
  }
  const details = json.data?.[0]?.details ?? [];
  return details
    .map((b) => ({
      asset: (b.ccy ?? "").toUpperCase(),
      free: Number(b.availBal ?? 0),
      locked: Number(b.frozenBal ?? 0),
    }))
    .filter((r) => r.asset && r.free + r.locked > 0);
}

async function fetchKucoin(creds: Creds): Promise<RawBalance[]> {
  const passphrase = requirePassphrase(creds, "kucoin");
  const signedPass = hmacSha256Base64(creds.apiSecret, passphrase);
  const ts = Date.now().toString();
  const method = "GET";
  const path = "/api/v1/accounts";
  const prehash = `${ts}${method}${path}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const res = await fetch(`https://api.kucoin.com${path}`, {
    headers: {
      "KC-API-KEY": creds.apiKey,
      "KC-API-SIGN": sign,
      "KC-API-TIMESTAMP": ts,
      "KC-API-PASSPHRASE": signedPass,
      "KC-API-KEY-VERSION": "2",
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`kucoin HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: string;
    data?: Array<{
      currency?: string;
      type?: string;
      available?: string;
      holds?: string;
      balance?: string;
    }>;
  };
  if (json.code != null && json.code !== "200000") {
    throw new Error(`kucoin code ${json.code}`);
  }
  // Prefer trade account; merge main into free if trade empty for asset.
  const byAsset = new Map<string, { free: number; locked: number }>();
  for (const row of json.data ?? []) {
    const asset = (row.currency ?? "").toUpperCase();
    if (!asset) continue;
    const typ = String(row.type ?? "").toLowerCase();
    if (typ && typ !== "trade" && typ !== "main") continue;
    const free = Number(row.available ?? 0);
    const locked = Number(row.holds ?? 0);
    if (!(free + locked > 0)) continue;
    const cur = byAsset.get(asset) ?? { free: 0, locked: 0 };
    if (typ === "trade") {
      cur.free += free;
      cur.locked += locked;
    } else {
      // main: count as free for equity / withdraw planning
      cur.free += free;
      cur.locked += locked;
    }
    byAsset.set(asset, cur);
  }
  return [...byAsset.entries()]
    .map(([asset, v]) => ({ asset, free: v.free, locked: v.locked }))
    .filter((r) => r.free + r.locked > 0);
}

function bitunixSha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

async function fetchBitunix(creds: Creds): Promise<RawBalance[]> {
  const nonce = randomBytes(16).toString("hex");
  const timestamp = Date.now().toString();
  const digest = bitunixSha256Hex(nonce + timestamp + creds.apiKey + "" + "");
  const sign = bitunixSha256Hex(digest + creds.apiSecret);
  const res = await fetch(
    "https://openapi.bitunix.com/api/spot/v1/user/account",
    {
      headers: {
        "api-key": creds.apiKey,
        nonce,
        timestamp,
        sign,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) throw new Error(`bitunix HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: string | number;
    data?: Array<{
      coin?: string;
      balance?: string | number;
      balanceLocked?: string | number;
    }>;
  };
  if (json.code != null && String(json.code) !== "0") {
    throw new Error(`bitunix code ${json.code}`);
  }
  return (json.data ?? [])
    .map((b) => {
      const free = Number(b.balance ?? 0);
      const locked = Number(b.balanceLocked ?? 0);
      return {
        asset: (b.coin ?? "").toUpperCase(),
        free,
        locked,
      };
    })
    .filter((r) => r.asset && r.free + r.locked > 0);
}

function coinwMd5Upper(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex").toUpperCase();
}

async function fetchCoinw(creds: Creds): Promise<RawBalance[]> {
  const params: Record<string, string> = { api_key: creds.apiKey };
  const sorted = Object.keys(params).sort();
  const signBody =
    sorted.map((k) => `${k}=${params[k]}`).join("&") +
    `&secret_key=${creds.apiSecret}`;
  const sign = coinwMd5Upper(signBody);
  const qs = Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k]!)}`)
    .join("&");
  const url =
    `https://api.coinw.com/api/v1/private?command=returnCompleteBalances` +
    `&sign=${sign}&${qs}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`coinw HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: string | number;
    success?: boolean;
    data?: Record<
      string,
      { available?: string | number; onOrders?: string | number }
    >;
  };
  const ok =
    String(json.code ?? "") === "200" || json.success === true;
  if (!ok) throw new Error(`coinw code ${json.code}`);
  return Object.entries(json.data ?? {})
    .map(([asset, b]) => {
      const free = Number(b.available ?? 0);
      const locked = Number(b.onOrders ?? 0);
      return {
        asset: asset.toUpperCase(),
        free,
        locked,
      };
    })
    .filter((r) => r.asset && r.free + r.locked > 0);
}

function phemexDecodeSecret(secret: string): Buffer {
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

async function fetchPhemex(creds: Creds): Promise<RawBalance[]> {
  const path = "/spot/wallets";
  const qs = "";
  const expiry = String(Math.floor(Date.now() / 1000) + 60);
  const payload = `${path}${qs}${expiry}`;
  const signature = createHmac("sha256", phemexDecodeSecret(creds.apiSecret))
    .update(payload)
    .digest("hex");
  const res = await fetch(`https://api.phemex.com${path}`, {
    headers: {
      "x-phemex-access-token": creds.apiKey,
      "x-phemex-request-expiry": expiry,
      "x-phemex-request-signature": signature,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`phemex HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: number;
    data?: Array<{
      currency?: string;
      balanceEv?: number;
      lockedTradingBalanceEv?: number;
      lockedWithdrawEv?: number;
    }>;
  };
  if (json.code != null && json.code !== 0) {
    throw new Error(`phemex code ${json.code}`);
  }
  // Spot wallets use currency valueScale (USDT/BTC/ETH = 8).
  const scale = 8;
  return (json.data ?? [])
    .map((b) => {
      const freeEv =
        Number(b.balanceEv ?? 0) -
        Number(b.lockedTradingBalanceEv ?? 0) -
        Number(b.lockedWithdrawEv ?? 0);
      const lockedEv =
        Number(b.lockedTradingBalanceEv ?? 0) +
        Number(b.lockedWithdrawEv ?? 0);
      return {
        asset: (b.currency ?? "").toUpperCase(),
        free: freeEv / 10 ** scale,
        locked: lockedEv / 10 ** scale,
      };
    })
    .filter((r) => r.asset && r.free + r.locked > 0);
}

async function fetchXt(creds: Creds): Promise<RawBalance[]> {
  const path = "/v4/balances";
  const recvWindow = "60000";
  const timestamp = String(Date.now());
  const payload =
    `xt-validate-algorithms=HmacSHA256&xt-validate-appkey=${creds.apiKey}` +
    `&xt-validate-recvwindow=${recvWindow}&xt-validate-timestamp=${timestamp}` +
    `#GET#${path}`;
  const signature = createHmac("sha256", creds.apiSecret)
    .update(payload)
    .digest("hex");
  const res = await fetch(`https://sapi.xt.com${path}`, {
    headers: {
      "xt-validate-algorithms": "HmacSHA256",
      "xt-validate-appkey": creds.apiKey,
      "xt-validate-recvwindow": recvWindow,
      "xt-validate-timestamp": timestamp,
      "xt-validate-signature": signature,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`xt HTTP ${res.status}`);
  const json = (await res.json()) as {
    rc?: number;
    mc?: string;
    result?: {
      assets?: Array<{
        currency?: string;
        availableAmount?: string | number;
        frozenAmount?: string | number;
      }>;
    };
  };
  if (json.rc != null && json.rc !== 0) {
    throw new Error(`xt code ${json.rc}: ${json.mc ?? ""}`);
  }
  return (json.result?.assets ?? [])
    .map((b) => {
      const free = Number(b.availableAmount ?? 0);
      const locked = Number(b.frozenAmount ?? 0);
      return {
        asset: (b.currency ?? "").toUpperCase(),
        free,
        locked,
      };
    })
    .filter((r) => r.asset && r.free + r.locked > 0);
}

/**
 * Spot + Funding (withdraw-only account).
 * Spendable cash for AP/sizing = Spot USDT only; Funding USDT → locked on USDT
 * row so equity still counts it (BingX Fund pattern).
 */
async function fetchBlofin(creds: Creds): Promise<RawBalance[]> {
  const spot = await fetchBlofinAccount(creds, "spot");
  let funding: RawBalance[] = [];
  try {
    funding = await fetchBlofinAccount(creds, "funding");
  } catch {
    // Funding may need TRANSFER permission; spot-only is still valid.
  }
  const spotUsdt = spot.find((r) => r.asset === "USDT") ?? {
    asset: "USDT",
    free: 0,
    locked: 0,
  };
  const fundingUsdt = funding.find((r) => r.asset === "USDT");
  const others = mergeRawBalances([
    spot.filter((r) => r.asset !== "USDT"),
    funding.filter((r) => r.asset !== "USDT"),
  ]);
  const usdtLocked =
    (spotUsdt.locked || 0) +
    (fundingUsdt ? fundingUsdt.free + fundingUsdt.locked : 0);
  const usdtRow: RawBalance = {
    asset: "USDT",
    free: spotUsdt.free || 0,
    locked: usdtLocked,
  };
  return [...others, usdtRow].filter((r) => r.free + r.locked > 0);
}

async function fetchBlofinAccount(
  creds: Creds,
  accountType: "spot" | "funding",
): Promise<RawBalance[]> {
  const passphrase = requirePassphrase(creds, "blofin");
  const path = `/api/v1/asset/balances?accountType=${accountType}`;
  const timestamp = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const prehash = `${path}GET${timestamp}${nonce}`;
  const hex = createHmac("sha256", creds.apiSecret).update(prehash).digest("hex");
  const signature = Buffer.from(hex, "utf8").toString("base64");
  const res = await fetch(`https://openapi.blofin.com${path}`, {
    headers: {
      "ACCESS-KEY": creds.apiKey,
      "ACCESS-SIGN": signature,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-NONCE": nonce,
      "ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`blofin ${accountType} HTTP ${res.status}`);
  const json = (await res.json()) as {
    code?: string | number;
    msg?: string;
    data?: Array<{
      currency?: string;
      available?: string;
      balance?: string;
      frozen?: string;
    }>;
  };
  if (json.code !== "0" && json.code !== 0) {
    throw new Error(`blofin ${accountType} code ${json.code}: ${json.msg ?? ""}`);
  }
  return (json.data ?? [])
    .map((b) => {
      const free = Number(b.available ?? 0);
      const locked = Number(b.frozen ?? 0);
      return {
        asset: (b.currency ?? "").toUpperCase(),
        free,
        locked,
      };
    })
    .filter((r) => r.asset && r.free + r.locked > 0);
}
