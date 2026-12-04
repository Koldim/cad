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
  const payload = `${path}${query}${expiry}${body}`;
  return createHmac("sha256", decodeApiSecret(secret))
    .update(payload)
    .digest("hex");
}

async function phemexRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const qs = Object.keys(query)
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const bodyStr = body ? JSON.stringify(body) : "";
  const expiry = String(Math.floor(Date.now() / 1000) + 60);
  const signature = sign(creds.apiSecret, path, qs, expiry, bodyStr);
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
    body: method === "GET" ? undefined : bodyStr || undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { code?: number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new WalletApiError(
      `phemex HTTP ${res.status}: ${text.slice(0, 200)}`,
    );
  }
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new WalletApiError(
      `phemex ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      String(json.code ?? res.status),
    );
  }
  return json.data;
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type ChainRow = {
  currencyName?: string;
  chainName?: string;
  displayName?: string;
  displayNetwork?: string;
  inUse?: boolean;
  permanentlyClosed?: number;
};

let chainCache: { at: number; byAsset: Map<string, ChainRow[]> } | null =
  null;

async function loadChains(asset: string): Promise<ChainRow[]> {
  const ccy = asset.toUpperCase();
  if (chainCache && Date.now() - chainCache.at < 60_000) {
    return chainCache.byAsset.get(ccy) ?? [];
  }
  const res = await fetch(
    `${BASE}/exchange/public/cfg/chain-settings?currency=${encodeURIComponent(ccy)}`,
    { signal: AbortSignal.timeout(20_000) },
  );
  const json = (await res.json()) as {
    code?: number;
    data?: Record<string, ChainRow[]> | ChainRow[];
  };
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new WalletApiError("phemex: chain-settings failed");
  }
  const byAsset = new Map<string, ChainRow[]>();
  if (Array.isArray(json.data)) {
    byAsset.set(ccy, json.data);
  } else {
    for (const [k, rows] of Object.entries(json.data ?? {})) {
      byAsset.set(k.toUpperCase(), rows);
    }
  }
  chainCache = { at: Date.now(), byAsset };
  return byAsset.get(ccy) ?? [];
}

/** Resolve Phemex chainName for CAD network id. */
export async function resolveNetworkRaw(
  _creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const chains = await loadChains(asset);
  for (const row of chains) {
    if (row.permanentlyClosed === 1 || row.inUse === false) continue;
    const candidates = [
      row.chainName,
      row.displayName,
      row.displayNetwork,
    ].filter(Boolean) as string[];
    for (const raw of candidates) {
      const { network: n } = normalizeNetwork(raw);
      if (
        n === network ||
        strip(raw) === strip(network) ||
        strip(raw).includes(strip(network)) ||
        strip(network).includes(strip(raw))
      ) {
        return String(row.chainName ?? raw);
      }
    }
  }
  throw new WalletApiError(`phemex: сеть ${network} не найдена для ${asset}`);
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chainName = await resolveNetworkRaw(creds, asset, network);
  const ccy = asset.toUpperCase();
  const data = (await phemexRequest(
    creds,
    "GET",
    "/exchange/wallets/v2/depositAddress",
    { currency: ccy, chainName },
  )) as { address?: string; tag?: string | null } | null;
  const address = String(data?.address ?? "").trim();
  if (!address) {
    throw new WalletApiError(
      `phemex: нет deposit address ${asset}/${network}`,
    );
  }
  return {
    exchange: "phemex",
    asset: ccy,
    network,
    networkRaw: chainName,
    address,
    tag: (data?.tag ?? "").toString().trim() || null,
  };
}

export async function withdrawUsdt(
  creds: WalletCreds,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const chainName =
    req.networkRaw ||
    (await resolveNetworkRaw(creds, req.asset, req.network));
  const amount = Number(req.amount.toFixed(8));
  const query: Record<string, string> = {
    currency: req.asset.toUpperCase(),
    address: req.address,
    amount: String(amount),
    chainName,
  };
  if ((req.tag ?? "").trim()) {
    query.addressTag = (req.tag ?? "").trim();
  }
  // Newer withdraw path accepts human `amount` (not amountEv).
  const data = (await phemexRequest(
    creds,
    "POST",
    "/phemex-withdraw/wallets/api/createWithdraw",
    query,
  )) as { id?: string | number; status?: string; feeRv?: string } | null;
  const id = String(data?.id ?? "");
  if (!id) throw new WalletApiError("phemex: withdraw id missing");
  const fee = data?.feeRv != null ? Number(data.feeRv) : null;
  return {
    exchange: "phemex",
    withdrawId: id,
    status: "pending",
    amount,
    fee: Number.isFinite(fee as number) ? fee : null,
    txId: null,
  };
}

function mapWdStatus(raw: string): WithdrawStatus["status"] {
  const u = raw.toLowerCase();
  if (u === "success" || u === "succeed") return "success";
  if (
    u === "rejected" ||
    u === "cancelled" ||
    u === "canceled" ||
    u === "expired" ||
    u.includes("failed")
  ) {
    return "failed";
  }
  return "pending";
}

export async function getWithdrawStatus(
  creds: WalletCreds,
  withdrawId: string,
): Promise<WithdrawStatus> {
  // History is per-currency; probe common transfer assets.
  for (const currency of ["USDT", "BTC", "ETH", "USDC"]) {
    try {
      const data = (await phemexRequest(
        creds,
        "GET",
        "/exchange/wallets/withdrawList",
        { currency, offset: "0", limit: "100" },
      )) as
        | Array<Record<string, unknown>>
        | { rows?: Array<Record<string, unknown>> }
        | null;
      const list = Array.isArray(data)
        ? data
        : Array.isArray((data as { rows?: unknown })?.rows)
          ? (data as { rows: Array<Record<string, unknown>> }).rows
          : [];
      const row =
        list.find(
          (r) =>
            String(r.id ?? r.withdrawId ?? "") === withdrawId,
        ) ?? null;
      if (!row) continue;
      const raw = String(row.status ?? row.withdrawStatus ?? "");
      return {
        withdrawId: String(row.id ?? withdrawId),
        status: mapWdStatus(raw),
        rawStatus: raw || "unknown",
        txId: row.txHash ? String(row.txHash) : null,
      };
    } catch {
      /* try next currency */
    }
  }
  return {
    withdrawId,
    status: "pending",
    rawStatus: "unknown",
    txId: null,
  };
}
