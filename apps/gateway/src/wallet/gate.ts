import { createHash } from "node:crypto";
import { normalizeNetwork } from "@cad/shared";
import { hmacSha512 } from "../crypto.js";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

const HOST = "https://api.gateio.ws";

async function gateRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  bodyObj?: Record<string, unknown>,
): Promise<unknown> {
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k]!)}`)
    .join("&");
  const body = bodyObj ? JSON.stringify(bodyObj) : "";
  const ts = Math.floor(Date.now() / 1000).toString();
  const bodySha = createHash("sha512").update(body).digest("hex");
  const signPayload = `${method}\n${path}\n${qs}\n${bodySha}\n${ts}`;
  const sign = hmacSha512(creds.apiSecret, signPayload);
  const url = `${HOST}${path}${qs ? `?${qs}` : ""}`;
  const res = await fetch(url, {
    method,
    headers: {
      KEY: creds.apiKey,
      Timestamp: ts,
      SIGN: sign,
      Accept: "application/json",
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    },
    body: method === "POST" ? body : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new WalletApiError(`gate HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg =
      typeof json === "object" && json && "message" in json
        ? String((json as { message?: string }).message)
        : text.slice(0, 200);
    throw new WalletApiError(`gate HTTP ${res.status}: ${msg}`, res.status);
  }
  return json;
}

export async function resolveChainRaw(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const rows = (await gateRequest(creds, "GET", "/api/v4/wallet/currency_chains", {
    currency: asset.toUpperCase(),
  })) as Array<{ chain?: string; name?: string }>;
  for (const c of rows ?? []) {
    const raw = c.chain || c.name || "";
    const { network: n } = normalizeNetwork(raw);
    if (n === network) return c.chain || raw;
  }
  // fallback: public currencies sometimes used; try common Gate codes
  const guess: Record<string, string> = {
    arbitrum: "ARBEVM",
    base: "BASEEVM",
    trc20: "TRX",
    erc20: "ETH",
  };
  if (guess[network]) return guess[network]!;
  throw new WalletApiError(`gate: сеть ${network} не найдена для ${asset}`);
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chain = await resolveChainRaw(creds, asset, network);
  const result = (await gateRequest(
    creds,
    "GET",
    "/api/v4/wallet/deposit_address",
    { currency: asset.toUpperCase(), chain },
  )) as {
    currency?: string;
    address?: string;
    payment_id?: string;
    memo?: string;
    tag?: string;
    multichain_addresses?: Array<{
      chain?: string;
      address?: string;
      payment_id?: string;
      payment_name?: string;
      memo?: string;
      tag?: string;
    }>;
  };
  const multi = result.multichain_addresses?.find((a) => a.chain === chain);
  const address = (multi?.address || result.address || "").trim();
  if (!address) {
    throw new WalletApiError(`gate: нет deposit address ${asset}/${network}`);
  }
  // Gate sometimes returns a UI placeholder while the address is still minting.
  if (
    /being generated|please wait|refresh this page|generating/i.test(address) ||
    address.length < 8 ||
    /\s/.test(address)
  ) {
    throw new WalletApiError(
      `gate: deposit address ещё генерируется (${asset}/${network}) — повторите позже`,
    );
  }
  const tag =
    (
      multi?.payment_id ||
      multi?.memo ||
      multi?.tag ||
      result.payment_id ||
      result.memo ||
      result.tag ||
      ""
    ).trim() || null;
  return {
    exchange: "gate",
    asset: asset.toUpperCase(),
    network,
    networkRaw: chain,
    address,
    tag,
  };
}

export async function withdrawUsdt(
  creds: WalletCreds,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const chain =
    req.networkRaw || (await resolveChainRaw(creds, req.asset, req.network));
  const amount = Number(req.amount.toFixed(6));
  const body: Record<string, unknown> = {
    currency: req.asset.toUpperCase(),
    address: req.address,
    amount: String(amount),
    chain,
  };
  if (req.tag) body.memo = req.tag;

  const result = (await gateRequest(
    creds,
    "POST",
    "/api/v4/withdrawals",
    {},
    body,
  )) as { id?: string | number; status?: string };
  const id = String(result.id ?? "");
  if (!id) throw new WalletApiError("gate: withdraw id missing");
  return {
    exchange: "gate",
    withdrawId: id,
    status: String(result.status ?? "PENDING"),
    amount,
    fee: null,
    txId: null,
  };
}

export async function getWithdrawStatus(
  creds: WalletCreds,
  withdrawId: string,
): Promise<WithdrawStatus> {
  const rows = (await gateRequest(creds, "GET", "/api/v4/wallet/withdrawals", {
    id: withdrawId,
  })) as Array<{ id?: string | number; status?: string; txid?: string }>;
  const row = Array.isArray(rows)
    ? rows.find((r) => String(r.id) === withdrawId) ?? rows[0]
    : null;
  if (!row) {
    return {
      withdrawId,
      status: "unknown",
      rawStatus: "not_found",
      txId: null,
    };
  }
  const raw = String(row.status ?? "");
  let status: WithdrawStatus["status"] = "pending";
  if (/DONE|SUCCEED|SUCCESS/i.test(raw)) status = "success";
  else if (/CANCEL|FAIL|REJECT|BANNED/i.test(raw)) status = "failed";
  return {
    withdrawId: String(row.id ?? withdrawId),
    status,
    rawStatus: raw,
    txId: row.txid ? String(row.txid) : null,
  };
}
