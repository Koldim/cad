import { createHmac, randomUUID } from "node:crypto";
import { normalizeNetwork } from "@cad/shared";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

const BASE = "https://openapi.blofin.com";

function requirePassphrase(creds: WalletCreds): string {
  const p = creds.passphrase?.trim();
  if (!p) {
    throw new WalletApiError("blofin: passphrase обязателен (Admin → ключи)");
  }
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

async function blofinRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const passphrase = requirePassphrase(creds);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  // BloFin chain labels include spaces/parens ("Tron (TRC20)", "Polygon POS").
  // Sign and fetch must use the same percent-encoded query or ACCESS-SIGN → 152409.
  const qs = Object.keys(query)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
    .join("&");
  const requestPath = qs ? `${path}?${qs}` : path;
  const bodyStr = body ? JSON.stringify(body) : "";
  const signature = sign(
    creds.apiSecret,
    requestPath,
    method,
    timestamp,
    nonce,
    bodyStr,
  );
  const res = await fetch(`${BASE}${requestPath}`, {
    method,
    headers: {
      "ACCESS-KEY": creds.apiKey,
      "ACCESS-SIGN": signature,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-NONCE": nonce,
      "ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr || undefined : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { code?: string | number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new WalletApiError(
      `blofin HTTP ${res.status}: ${text.slice(0, 200)}`,
    );
  }
  if (!res.ok || !codeOk(json.code)) {
    throw new WalletApiError(
      `blofin ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      String(json.code ?? res.status),
    );
  }
  return json.data;
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type CurrencyRow = {
  currency?: string;
  chain?: string;
  withdrawFee?: string;
  withdrawMinAmount?: string;
  isDepositAvailable?: number;
  isWithdrawAvailable?: number;
};

let currencyCache: { at: number; rows: CurrencyRow[] } | null = null;

async function loadCurrencies(creds: WalletCreds): Promise<CurrencyRow[]> {
  if (currencyCache && Date.now() - currencyCache.at < 60_000) {
    return currencyCache.rows;
  }
  const data = (await blofinRequest(
    creds,
    "GET",
    "/api/v1/asset/currencies",
  )) as CurrencyRow[] | null;
  const rows = Array.isArray(data) ? data : [];
  currencyCache = { at: Date.now(), rows };
  return rows;
}

/** Resolve BloFin chain label (e.g. TRC20, ERC20) for CAD network id. */
export async function resolveNetworkRaw(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const ccy = asset.toUpperCase();
  const rows = await loadCurrencies(creds);
  for (const row of rows) {
    if (String(row.currency ?? "").toUpperCase() !== ccy) continue;
    const raw = String(row.chain ?? "").trim();
    if (!raw) continue;
    const { network: n } = normalizeNetwork(raw);
    if (
      n === network ||
      strip(raw) === strip(network) ||
      strip(raw).includes(strip(network)) ||
      strip(network).includes(strip(raw))
    ) {
      return raw;
    }
  }
  throw new WalletApiError(`blofin: сеть ${network} не найдена для ${asset}`);
}

async function freeInAccount(
  creds: WalletCreds,
  accountType: "spot" | "funding",
  asset: string,
): Promise<number> {
  const want = asset.toUpperCase();
  const data = (await blofinRequest(creds, "GET", "/api/v1/asset/balances", {
    accountType,
    currency: want,
  })) as Array<{
    currency?: string;
    available?: string;
    balance?: string;
    frozen?: string;
  }> | null;
  const row = (data ?? []).find(
    (b) => String(b.currency ?? "").toUpperCase() === want,
  );
  return Math.max(0, Number(row?.available ?? row?.balance ?? 0) || 0);
}

export async function transferAccounts(
  creds: WalletCreds,
  params: {
    asset: string;
    amount: number;
    fromAccount: "spot" | "funding";
    toAccount: "spot" | "funding";
  },
): Promise<void> {
  const amount = Number(params.amount.toFixed(8));
  if (!(amount > 0)) return;
  await blofinRequest(creds, "POST", "/api/v1/asset/transfer", {}, {
    currency: params.asset.toUpperCase(),
    amount: String(amount),
    fromAccount: params.fromAccount,
    toAccount: params.toAccount,
  });
}

/** Ensure Spot has enough of `asset` (pull shortfall from Funding). */
export async function ensureSpotForTrade(
  creds: WalletCreds,
  asset: string,
  needQty: number,
): Promise<{ spotFree: number; transferred: number }> {
  const need = Math.max(0, needQty);
  const coin = asset.toUpperCase();
  const spotFree = await freeInAccount(creds, "spot", coin);
  if (spotFree + 1e-8 >= need) {
    return { spotFree, transferred: 0 };
  }
  const buffer = coin === "USDT" ? 0.05 : need * 0.001;
  const shortfall = need - spotFree + buffer;
  const fundingFree = await freeInAccount(creds, "funding", coin);
  const transferAmt = Math.min(shortfall, fundingFree);
  const minAmt = coin === "USDT" ? 0.01 : 1e-6;
  if (!(transferAmt > minAmt)) {
    throw new WalletApiError(
      `blofin: Spot ${coin} ${spotFree} < ${need}, Funding ${fundingFree} — пополните Spot`,
    );
  }
  await transferAccounts(creds, {
    asset: coin,
    amount: transferAmt,
    fromAccount: "funding",
    toAccount: "spot",
  });
  const after = await freeInAccount(creds, "spot", coin);
  return { spotFree: after, transferred: transferAmt };
}

export async function ensureSpotUsdt(
  creds: WalletCreds,
  needUsdt: number,
): Promise<{ spotFree: number; transferred: number }> {
  return ensureSpotForTrade(creds, "USDT", needUsdt);
}

/**
 * Only funding account supports withdrawal — pull shortfall from Spot → Funding.
 */
export async function ensureFundingForWithdraw(
  creds: WalletCreds,
  asset: string,
  needQty: number,
): Promise<{ fundingFree: number; transferred: number }> {
  const need = Math.max(0, needQty);
  const coin = asset.toUpperCase();
  const fundingFree = await freeInAccount(creds, "funding", coin);
  if (fundingFree + 1e-8 >= need) {
    return { fundingFree, transferred: 0 };
  }
  const buffer = coin === "USDT" ? 0.05 : need * 0.001;
  const shortfall = need - fundingFree + buffer;
  const spotFree = await freeInAccount(creds, "spot", coin);
  const transferAmt = Math.min(shortfall, spotFree);
  const minAmt = coin === "USDT" ? 0.01 : 1e-6;
  if (!(transferAmt > minAmt)) {
    throw new WalletApiError(
      `blofin: Funding ${coin} ${fundingFree} < ${need}, Spot ${spotFree} — пополните Funding`,
    );
  }
  await transferAccounts(creds, {
    asset: coin,
    amount: transferAmt,
    fromAccount: "spot",
    toAccount: "funding",
  });
  const after = await freeInAccount(creds, "funding", coin);
  return { fundingFree: after, transferred: transferAmt };
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chain = await resolveNetworkRaw(creds, asset, network);
  const ccy = asset.toUpperCase();
  const data = (await blofinRequest(creds, "GET", "/api/v1/asset/deposit-address", {
    currency: ccy,
    chain,
  })) as
    | { address?: string; tag?: string | null; chain?: string }
    | Array<{ address?: string; tag?: string | null; chain?: string }>
    | null;
  const row = Array.isArray(data) ? data[0] : data;
  const address = String(row?.address ?? "").trim();
  if (!address) {
    throw new WalletApiError(
      `blofin: нет deposit address ${asset}/${network}`,
    );
  }
  return {
    exchange: "blofin",
    asset: ccy,
    network,
    networkRaw: String(row?.chain ?? chain),
    address,
    tag: (row?.tag ?? "").toString().trim() || null,
  };
}

export async function withdrawUsdt(
  creds: WalletCreds,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const chain =
    req.networkRaw ||
    (await resolveNetworkRaw(creds, req.asset, req.network));
  const amount = Number(req.amount.toFixed(8));
  // Docs: only funding account supports withdrawal + trusted address required.
  await ensureFundingForWithdraw(creds, req.asset, amount);
  const body: Record<string, unknown> = {
    currency: req.asset.toUpperCase(),
    amount: String(amount),
    dest: "onchain",
    chain,
    address: req.address,
  };
  if ((req.tag ?? "").trim()) {
    body.tag = (req.tag ?? "").trim();
  }
  const data = (await blofinRequest(
    creds,
    "POST",
    "/api/v1/asset/withdrawal-apply",
    {},
    body,
  )) as { withdrawId?: string | number } | null;
  const id = String(data?.withdrawId ?? "");
  if (!id) throw new WalletApiError("blofin: withdraw id missing");
  return {
    exchange: "blofin",
    withdrawId: id,
    status: "pending",
    amount,
    fee: null,
    txId: null,
  };
}

function mapWdStatus(raw: string): WithdrawStatus["status"] {
  // 0 review, 2 failed, 3 success, 4 canceled, 6 kyt, 7 processing
  if (raw === "3") return "success";
  if (raw === "2" || raw === "4") return "failed";
  return "pending";
}

export async function getWithdrawStatus(
  creds: WalletCreds,
  withdrawId: string,
): Promise<WithdrawStatus> {
  try {
    const data = (await blofinRequest(
      creds,
      "GET",
      "/api/v1/asset/withdrawal-history",
      { withdrawId, limit: "20" },
    )) as Array<Record<string, unknown>> | null;
    const list = Array.isArray(data) ? data : [];
    const row =
      list.find((r) => String(r.withdrawId ?? "") === withdrawId) ?? list[0];
    if (row) {
      const raw = String(row.state ?? "");
      return {
        withdrawId: String(row.withdrawId ?? withdrawId),
        status: mapWdStatus(raw),
        rawStatus: raw || "unknown",
        txId: row.txId ? String(row.txId) : null,
      };
    }
  } catch {
    /* pending */
  }
  return {
    withdrawId,
    status: "pending",
    rawStatus: "unknown",
    txId: null,
  };
}
