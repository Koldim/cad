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

const BASE = "https://www.okx.com";

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

function requirePassphrase(creds: WalletCreds): string {
  const p = creds.passphrase?.trim();
  if (!p) {
    throw new WalletApiError("okx: passphrase обязателен (Admin → ключи)");
  }
  return p;
}

async function okxRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const passphrase = requirePassphrase(creds);
  const ts = new Date().toISOString();
  const qs = Object.keys(query)
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const bodyStr = body ? JSON.stringify(body) : "";
  const requestPath = qs ? `${path}?${qs}` : path;
  const prehash = `${ts}${method}${requestPath}${bodyStr}`;
  const sign = hmacSha256Base64(creds.apiSecret, prehash);
  const url = `${BASE}${requestPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      "OK-ACCESS-KEY": creds.apiKey,
      "OK-ACCESS-SIGN": sign,
      "OK-ACCESS-TIMESTAMP": ts,
      "OK-ACCESS-PASSPHRASE": passphrase,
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
    throw new WalletApiError(`okx HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (json.code != null && json.code !== "0")) {
    throw new WalletApiError(
      `okx ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      json.code,
    );
  }
  return json.data;
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** OKX chain like `USDT-TRC20` / `USDT-Arbitrum One` → bare network for normalize. */
function chainWithoutCcy(ccy: string, chain: string): string {
  const prefix = `${ccy.toUpperCase()}-`;
  if (chain.toUpperCase().startsWith(prefix)) {
    return chain.slice(prefix.length);
  }
  return chain;
}

/** Resolve OKX chain code for normalized network. */
export async function resolveChainRaw(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const ccy = asset.toUpperCase();
  const data = (await okxRequest(creds, "GET", "/api/v5/asset/currencies", {
    ccy,
  })) as Array<{
    ccy?: string;
    chain?: string;
    canWd?: boolean | string;
    canDep?: boolean | string;
  }>;
  const matches: Array<{ raw: string; canWd: boolean }> = [];
  for (const row of data ?? []) {
    const raw = row.chain || "";
    if (!raw) continue;
    const bare = chainWithoutCcy(ccy, raw);
    const { network: n } = normalizeNetwork(bare);
    if (
      n === network ||
      strip(bare) === strip(network) ||
      strip(raw) === strip(network)
    ) {
      const canWd = row.canWd === true || row.canWd === "true" || row.canWd === "1";
      matches.push({ raw, canWd });
    }
  }
  // Prefer withdraw-enabled chain (e.g. FIL-Filecoin over deposit-only FIL-FEVM).
  const preferred = matches.find((m) => m.canWd) ?? matches[0];
  if (preferred) return preferred.raw;
  throw new WalletApiError(`okx: сеть ${network} не найдена для ${asset}`);
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chain = await resolveChainRaw(creds, asset, network);
  const data = (await okxRequest(
    creds,
    "GET",
    "/api/v5/asset/deposit-address",
    { ccy: asset.toUpperCase() },
  )) as Array<{
    addr?: string;
    tag?: string;
    memo?: string;
    pmtId?: string;
    /** OKX often puts memo here (TON/INJ/…) instead of top-level tag. */
    addrEx?: { comment?: string; memo?: string; tag?: string } | null;
    chain?: string;
    ccy?: string;
  }>;
  const list = Array.isArray(data) ? data : [];
  const row =
    list.find((r) => (r.chain ?? "") === chain) ??
    list.find((r) => {
      const bare = chainWithoutCcy(asset, r.chain ?? "");
      const { network: n } = normalizeNetwork(bare);
      return n === network;
    });
  const address = (row?.addr ?? "").trim();
  if (!address) {
    throw new WalletApiError(`okx: нет deposit address ${asset}/${network}`);
  }
  const ex = row?.addrEx;
  const tag =
    (
      row?.tag ||
      row?.memo ||
      row?.pmtId ||
      ex?.comment ||
      ex?.memo ||
      ex?.tag ||
      ""
    ).trim() || null;
  return {
    exchange: "okx",
    asset: asset.toUpperCase(),
    network,
    networkRaw: row?.chain || chain,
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
    ccy: req.asset.toUpperCase(),
    amt: String(amount),
    dest: "4", // on-chain
    toAddr: req.address,
    chain,
  };
  if (req.tag) {
    // OKX uses toAddr with tag appended for some chains; also accept memo via fee params
    body.toAddr = req.tag ? `${req.address}` : req.address;
  }
  if (req.clientRequestId) {
    body.clientId = req.clientRequestId
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 32);
  }

  const data = (await okxRequest(
    creds,
    "POST",
    "/api/v5/asset/withdrawal",
    {},
    body,
  )) as Array<{ wdId?: string; clientId?: string }>;
  const row = Array.isArray(data) ? data[0] : null;
  const id = String(row?.wdId ?? row?.clientId ?? "");
  if (!id) throw new WalletApiError("okx: withdraw id missing");
  return {
    exchange: "okx",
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
  const data = (await okxRequest(
    creds,
    "GET",
    "/api/v5/asset/withdrawal-history",
    { wdId: withdrawId },
  )) as Array<{
    wdId?: string;
    clientId?: string;
    state?: string;
    txId?: string;
  }>;
  const list = Array.isArray(data) ? data : [];
  const row =
    list.find(
      (r) =>
        String(r.wdId) === withdrawId || String(r.clientId) === withdrawId,
    ) ?? list[0];
  if (!row) {
    return {
      withdrawId,
      status: "unknown",
      rawStatus: "not_found",
      txId: null,
    };
  }
  // OKX: -3 canceling, -2 canceled, -1 failed, 0 waiting, 1 pending, 2 success, …
  const code = String(row.state ?? "");
  let status: WithdrawStatus["status"] = "pending";
  if (code === "2") {
    status = "success";
  } else if (
    code === "-1" ||
    code === "-2" ||
    code === "-3" ||
    code === "6" ||
    /fail|cancel|reject/i.test(code)
  ) {
    status = "failed";
  }
  return {
    withdrawId: String(row.wdId ?? withdrawId),
    status,
    rawStatus: code,
    txId: row.txId ? String(row.txId) : null,
  };
}
