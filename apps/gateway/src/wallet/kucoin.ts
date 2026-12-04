import { createHmac } from "node:crypto";
import { normalizeNetwork } from "@cad/shared";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

const BASE = "https://api.kucoin.com";

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

function requirePassphrase(creds: WalletCreds): string {
  const p = creds.passphrase?.trim();
  if (!p) {
    throw new WalletApiError("kucoin: passphrase обязателен (Admin → ключи)");
  }
  return p;
}

/** API key version 2: passphrase is HMAC'd with secret. */
function signedPassphrase(creds: WalletCreds): string {
  return hmacSha256Base64(creds.apiSecret, requirePassphrase(creds));
}

async function kucoinRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const ts = Date.now().toString();
  const qs = Object.keys(query)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const requestPath = qs ? `${path}?${qs}` : path;
  const bodyStr = body ? JSON.stringify(body) : "";
  const prehash = `${ts}${method}${requestPath}${bodyStr}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const res = await fetch(`${BASE}${requestPath}`, {
    method,
    headers: {
      "KC-API-KEY": creds.apiKey,
      "KC-API-SIGN": sign,
      "KC-API-TIMESTAMP": ts,
      "KC-API-PASSPHRASE": signedPassphrase(creds),
      "KC-API-KEY-VERSION": "2",
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { code?: string; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new WalletApiError(`kucoin HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (json.code != null && json.code !== "200000")) {
    throw new WalletApiError(
      `kucoin ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      json.code,
    );
  }
  return json.data;
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type KucoinChain = {
  chainName?: string;
  /** API chain id for deposit/withdraw (e.g. trx, bsc) — not the display name. */
  chain?: string;
  chainId?: string;
  isWithdrawEnabled?: boolean;
  isDepositEnabled?: boolean;
  withdrawalMinSize?: string;
  withdrawalMinFee?: string;
};

type KucoinCurrency = {
  currency?: string;
  chains?: KucoinChain[];
};

function chainApiId(row: KucoinChain): string {
  return String(row.chainId ?? row.chain ?? "").trim();
}

function chainLabel(row: KucoinChain): string {
  return String(row.chainName ?? row.chainId ?? row.chain ?? "").trim();
}

/** Resolve KuCoin chain *API id* for a normalized network (deposit/wd need id, not label). */
export async function resolveChainRaw(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const ccy = asset.toUpperCase();
  const data = (await kucoinRequest(
    creds,
    "GET",
    `/api/v3/currencies/${encodeURIComponent(ccy)}`,
  )) as KucoinCurrency;
  const chains = data?.chains ?? [];
  for (const row of chains) {
    const id = chainApiId(row);
    const label = chainLabel(row);
    if (!id && !label) continue;
    const candidates = [id, label].filter(Boolean);
    for (const raw of candidates) {
      const { network: n } = normalizeNetwork(raw);
      if (
        n === network ||
        strip(raw) === strip(network) ||
        strip(raw).includes(strip(network)) ||
        strip(network).includes(strip(raw))
      ) {
        // Prefer API id; fall back to label only if id missing.
        return id || label;
      }
    }
  }
  throw new WalletApiError(`kucoin: сеть ${network} не найдена для ${asset}`);
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chain = await resolveChainRaw(creds, asset, network);
  const ccy = asset.toUpperCase();
  type AddrRow = { address?: string; memo?: string; chain?: string };
  let row: AddrRow | null = null;

  try {
    const data = (await kucoinRequest(
      creds,
      "GET",
      "/api/v1/deposit-addresses",
      { currency: ccy, chain },
    )) as AddrRow | AddrRow[] | null;
    row = Array.isArray(data) ? (data[0] ?? null) : data;
  } catch (err) {
    // 204000 = no deposit address yet → create below
    const msg = err instanceof Error ? err.message : String(err);
    if (!/204000/.test(msg)) throw err;
  }

  if (!(row?.address ?? "").trim()) {
    const created = (await kucoinRequest(
      creds,
      "POST",
      "/api/v1/deposit-addresses",
      {},
      { currency: ccy, chain },
    )) as AddrRow | AddrRow[];
    row = Array.isArray(created) ? (created[0] ?? null) : created;
  }

  const address = (row?.address ?? "").trim();
  if (!address) {
    throw new WalletApiError(`kucoin: нет deposit address ${asset}/${network}`);
  }
  return {
    exchange: "kucoin",
    asset: ccy,
    network,
    networkRaw: String(row?.chain ?? chain),
    address,
    tag: (row?.memo ?? "").trim() || null,
  };
}

export async function withdrawUsdt(
  creds: WalletCreds,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const chain =
    req.networkRaw || (await resolveChainRaw(creds, req.asset, req.network));
  const amount = Number(req.amount.toFixed(8));
  const body: Record<string, unknown> = {
    currency: req.asset.toUpperCase(),
    address: req.address,
    amount: amount,
    chain,
  };
  if (req.tag) body.memo = req.tag;

  const data = (await kucoinRequest(
    creds,
    "POST",
    "/api/v1/withdrawals",
    {},
    body,
  )) as { withdrawalId?: string };
  const id = String(data?.withdrawalId ?? "");
  if (!id) throw new WalletApiError("kucoin: withdraw id missing");
  return {
    exchange: "kucoin",
    withdrawId: id,
    status: "pending",
    amount,
    fee: null,
    txId: null,
  };
}

export async function getWithdrawStatus(
  creds: WalletCreds,
  withdrawId: string,
): Promise<WithdrawStatus> {
  const data = (await kucoinRequest(
    creds,
    "GET",
    `/api/v1/withdrawals/${encodeURIComponent(withdrawId)}`,
  )) as {
    id?: string;
    status?: string;
    walletTxId?: string;
  };
  const raw = String(data?.status ?? "");
  const u = raw.toUpperCase();
  let status: WithdrawStatus["status"] = "pending";
  if (u === "SUCCESS" || u === "COMPLETED" || u === "WALLET_PROCESSING") {
    // WALLET_PROCESSING still in flight — keep pending unless SUCCESS
    if (u === "SUCCESS" || u === "COMPLETED") status = "success";
  }
  if (
    u === "FAILURE" ||
    u === "FAILED" ||
    u === "CANCEL" ||
    u === "CANCELLED"
  ) {
    status = "failed";
  }
  return {
    withdrawId: String(data?.id ?? withdrawId),
    status,
    rawStatus: raw || "unknown",
    txId: data?.walletTxId ? String(data.walletTxId) : null,
  };
}
