import { createHash, randomBytes } from "node:crypto";
import { normalizeNetwork } from "@cad/shared";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

const BASE = "https://openapi.bitunix.com";

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function nonce32(): string {
  return randomBytes(16).toString("hex");
}

function signRequest(
  apiKey: string,
  secretKey: string,
  query: Record<string, string>,
  bodyStr: string,
): { nonce: string; timestamp: string; sign: string } {
  const nonce = nonce32();
  const timestamp = Date.now().toString();
  const queryParams = Object.keys(query)
    .sort()
    .map((k) => `${k}${query[k]}`)
    .join("");
  const digest = sha256Hex(
    nonce + timestamp + apiKey + queryParams + bodyStr,
  );
  const sign = sha256Hex(digest + secretKey);
  return { nonce, timestamp, sign };
}

async function bitunixRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const bodyStr = body ? JSON.stringify(body) : "";
  const { nonce, timestamp, sign } = signRequest(
    creds.apiKey,
    creds.apiSecret,
    query,
    bodyStr,
  );
  const qs = Object.keys(query)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const url = qs ? `${BASE}${path}?${qs}` : `${BASE}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      "api-key": creds.apiKey,
      nonce,
      timestamp,
      sign,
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
      `bitunix HTTP ${res.status}: ${text.slice(0, 200)}`,
    );
  }
  if (!res.ok || String(json.code ?? "") !== "0") {
    throw new WalletApiError(
      `bitunix ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      String(json.code ?? res.status),
    );
  }
  return json.data;
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type NetRow = {
  name?: string;
  network?: string;
  chain?: string;
  withdrawFee?: string | number;
  withdrawMin?: string | number;
  depositOpen?: number;
  withdrawOpen?: number;
  isOpen?: number;
};

type CoinRow = {
  name?: string;
  networks?: NetRow[];
};

function networkRaw(row: NetRow): string {
  return String(row.network ?? row.name ?? row.chain ?? "").trim();
}

/** Resolve Bitunix network label (e.g. "Tron (TRC-20)") for CAD network id. */
export async function resolveNetworkRaw(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const ccy = asset.toUpperCase();
  // Public coin/network catalog — call without relying on auth body.
  const data = (await bitunixRequest(
    creds,
    "GET",
    "/api/spot/v1/common/coin/coin_network/list",
  )) as CoinRow[] | null;
  const coin = (data ?? []).find(
    (c) => String(c.name ?? "").toUpperCase() === ccy,
  );
  const nets = coin?.networks ?? [];
  for (const row of nets) {
    const raw = networkRaw(row);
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
  throw new WalletApiError(`bitunix: сеть ${network} не найдена для ${asset}`);
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const net = await resolveNetworkRaw(creds, asset, network);
  const ccy = asset.toUpperCase();
  const data = (await bitunixRequest(
    creds,
    "POST",
    "/api/spot/v1/deposit/address",
    {},
    { coin: ccy, network: net },
  )) as
    | Array<{ coin?: string; network?: string; address?: string; memo?: string }>
    | { address?: string; memo?: string; network?: string }
    | null;
  const row = Array.isArray(data) ? (data[0] ?? null) : data;
  const address = (row?.address ?? "").trim();
  if (!address) {
    throw new WalletApiError(`bitunix: нет deposit address ${asset}/${network}`);
  }
  return {
    exchange: "bitunix",
    asset: ccy,
    network,
    networkRaw: String(
      (row as { network?: string } | null)?.network ?? net,
    ),
    address,
    tag: (row?.memo ?? "").trim() || null,
  };
}

export async function withdrawUsdt(
  creds: WalletCreds,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const network =
    req.networkRaw || (await resolveNetworkRaw(creds, req.asset, req.network));
  const amount = Number(req.amount.toFixed(8));
  const body: Record<string, unknown> = {
    coin: req.asset.toUpperCase(),
    network,
    address: req.address,
    amount,
  };
  if (req.tag) body.memo = req.tag;

  const data = await bitunixRequest(
    creds,
    "POST",
    "/api/spot/v1/withdraw",
    {},
    body,
  );
  // API may return data as string id or { withdrawId }
  const id =
    typeof data === "string"
      ? data
      : String(
          (data as { withdrawId?: string } | null)?.withdrawId ?? data ?? "",
        );
  if (!id) throw new WalletApiError("bitunix: withdraw id missing");
  return {
    exchange: "bitunix",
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
  const data = (await bitunixRequest(
    creds,
    "POST",
    "/api/spot/v1/withdraw_transfer/page",
    {},
    { id: withdrawId, limit: 10 },
  )) as Array<Record<string, unknown>> | Record<string, unknown> | null;

  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { data?: unknown }).data)
      ? ((data as { data: Array<Record<string, unknown>> }).data)
      : data
        ? [data as Record<string, unknown>]
        : [];
  const row =
    list.find((r) => String(r.id ?? "") === withdrawId) ?? list[0] ?? null;
  const raw = String(row?.status ?? "");
  const u = raw.toLowerCase();
  let status: WithdrawStatus["status"] = "pending";
  if (u === "success" || u === "completed") status = "success";
  if (u === "fail" || u === "failed" || u === "cancelled" || u === "canceled") {
    status = "failed";
  }
  return {
    withdrawId: String(row?.id ?? withdrawId),
    status,
    rawStatus: raw || "unknown",
    txId: row?.transactionHash ? String(row.transactionHash) : null,
  };
}
