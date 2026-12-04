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

const BASE = "https://sapi.xt.com";
const RECV_WINDOW = "60000";

function sign(
  secret: string,
  apiKey: string,
  timestamp: string,
  method: string,
  path: string,
  bodyOrQuery: string,
): string {
  let payload =
    `xt-validate-algorithms=HmacSHA256&xt-validate-appkey=${apiKey}` +
    `&xt-validate-recvwindow=${RECV_WINDOW}&xt-validate-timestamp=${timestamp}` +
    `#${method}#${path}`;
  if (bodyOrQuery) payload += `#${bodyOrQuery}`;
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function sortedQueryRaw(query: Record<string, string>): string {
  return Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join("&");
}

async function xtRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const timestamp = String(Date.now());
  const bodyStr = body ? JSON.stringify(body) : "";
  const qsRaw = sortedQueryRaw(query);
  const signTail = method === "GET" ? qsRaw : bodyStr;
  const signature = sign(
    creds.apiSecret,
    creds.apiKey,
    timestamp,
    method,
    path,
    signTail,
  );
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
      "xt-validate-algorithms": "HmacSHA256",
      "xt-validate-appkey": creds.apiKey,
      "xt-validate-recvwindow": RECV_WINDOW,
      "xt-validate-timestamp": timestamp,
      "xt-validate-signature": signature,
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr || undefined : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { rc?: number; mc?: string; result?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new WalletApiError(
      `xt HTTP ${res.status}: ${text.slice(0, 200)}`,
    );
  }
  if (!res.ok || json.rc !== 0) {
    throw new WalletApiError(
      `xt ${json.rc ?? res.status}: ${json.mc ?? text.slice(0, 200)}`,
      String(json.rc ?? res.status),
    );
  }
  return json.result;
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type ChainRow = {
  chain?: string;
  depositEnabled?: boolean;
  withdrawEnabled?: boolean;
  withdrawFeeAmount?: number;
  withdrawMinAmount?: number;
};

type CurrencyRow = {
  currency?: string;
  supportChains?: ChainRow[];
};

let chainCache: { at: number; byAsset: Map<string, ChainRow[]> } | null =
  null;

async function loadChains(asset: string): Promise<ChainRow[]> {
  const ccy = asset.toLowerCase();
  if (chainCache && Date.now() - chainCache.at < 60_000) {
    return chainCache.byAsset.get(ccy) ?? [];
  }
  const res = await fetch(
    `${BASE}/v4/public/wallet/support/currency?currencies=${encodeURIComponent(ccy)}`,
    { signal: AbortSignal.timeout(20_000) },
  );
  const json = (await res.json()) as {
    rc?: number;
    result?: CurrencyRow[];
  };
  if (!res.ok || json.rc !== 0) {
    throw new WalletApiError("xt: wallet/support/currency failed");
  }
  const byAsset = new Map<string, ChainRow[]>();
  for (const row of json.result ?? []) {
    const cur = String(row.currency ?? "").toLowerCase();
    if (cur) byAsset.set(cur, row.supportChains ?? []);
  }
  chainCache = { at: Date.now(), byAsset };
  return byAsset.get(ccy) ?? [];
}

/** Resolve XT chain label (e.g. Tron, Ethereum) for CAD network id. */
export async function resolveNetworkRaw(
  _creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const chains = await loadChains(asset);
  for (const row of chains) {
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
  throw new WalletApiError(`xt: сеть ${network} не найдена для ${asset}`);
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chain = await resolveNetworkRaw(creds, asset, network);
  const ccy = asset.toLowerCase();
  const data = (await xtRequest(creds, "GET", "/v4/deposit/address", {
    currency: ccy,
    chain,
  })) as { address?: string; memo?: string | null } | null;
  const address = String(data?.address ?? "").trim();
  if (!address) {
    throw new WalletApiError(`xt: нет deposit address ${asset}/${network}`);
  }
  return {
    exchange: "xt",
    asset: asset.toUpperCase(),
    network,
    networkRaw: chain,
    address,
    tag: (data?.memo ?? "").toString().trim() || null,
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
  const body: Record<string, unknown> = {
    currency: req.asset.toLowerCase(),
    chain,
    amount: String(amount),
    address: req.address,
  };
  if ((req.tag ?? "").trim()) {
    body.memo = (req.tag ?? "").trim();
  }
  // XT requires withdraw address whitelist (WITHDRAW_004 if missing).
  const data = (await xtRequest(
    creds,
    "POST",
    "/v4/withdraw",
    {},
    body,
  )) as { id?: string | number } | null;
  const id = String(data?.id ?? "");
  if (!id) throw new WalletApiError("xt: withdraw id missing");
  return {
    exchange: "xt",
    withdrawId: id,
    status: "pending",
    amount,
    fee: null,
    txId: null,
  };
}

function mapWdStatus(raw: string): WithdrawStatus["status"] {
  const u = raw.toUpperCase();
  if (u === "SUCCESS" || u === "COMPLETED") return "success";
  if (
    u === "FAIL" ||
    u === "FAILED" ||
    u === "REJECTED" ||
    u === "CANCEL" ||
    u === "CANCELED" ||
    u === "CANCELLED"
  ) {
    return "failed";
  }
  return "pending";
}

export async function getWithdrawStatus(
  creds: WalletCreds,
  withdrawId: string,
): Promise<WithdrawStatus> {
  try {
    const data = (await xtRequest(creds, "GET", "/v4/withdraw/history", {
      limit: "50",
    })) as
      | { items?: Array<Record<string, unknown>> }
      | Array<Record<string, unknown>>
      | null;
    const list = Array.isArray(data)
      ? data
      : Array.isArray(data?.items)
        ? data.items
        : [];
    const row =
      list.find((r) => String(r.id ?? "") === withdrawId) ?? null;
    if (row) {
      const raw = String(row.status ?? "");
      return {
        withdrawId: String(row.id ?? withdrawId),
        status: mapWdStatus(raw),
        rawStatus: raw || "unknown",
        txId: row.transactionId ? String(row.transactionId) : null,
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
