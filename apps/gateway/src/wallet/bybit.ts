import { hmacSha256 } from "../crypto.js";
import { normalizeNetwork } from "@cad/shared";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

const BASE = "https://api.bybit.com";
const RECV = "5000";

async function bybitRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<unknown> {
  const ts = Date.now().toString();
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const bodyStr = body ? JSON.stringify(body) : "";
  const signPayload =
    method === "GET"
      ? `${ts}${creds.apiKey}${RECV}${qs}`
      : `${ts}${creds.apiKey}${RECV}${bodyStr}`;
  const sign = hmacSha256(creds.apiSecret, signPayload);
  const url = `${BASE}${path}${qs ? `?${qs}` : ""}`;
  const res = await fetch(url, {
    method,
    headers: {
      "X-BAPI-API-KEY": creds.apiKey,
      "X-BAPI-TIMESTAMP": ts,
      "X-BAPI-RECV-WINDOW": RECV,
      "X-BAPI-SIGN": sign,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    body: method === "POST" ? bodyStr : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { retCode?: number; retMsg?: string; result?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new WalletApiError(`bybit HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || json.retCode !== 0) {
    throw new WalletApiError(
      `bybit ${json.retCode ?? res.status}: ${json.retMsg ?? text.slice(0, 200)}`,
      json.retCode,
    );
  }
  return json.result;
}

/** Resolve exchange chain code for normalized network (e.g. arbitrum → ARBI). */
export async function resolveChainRaw(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const result = (await bybitRequest(
    creds,
    "GET",
    "/v5/asset/coin/query-info",
    { coin: asset.toUpperCase() },
  )) as {
    rows?: Array<{
      coin?: string;
      chains?: Array<{ chain?: string; chainType?: string }>;
    }>;
  };
  const row = result.rows?.find(
    (r) => (r.coin ?? "").toUpperCase() === asset.toUpperCase(),
  );
  for (const c of row?.chains ?? []) {
    const raw = c.chain || c.chainType || "";
    const { network: n } = normalizeNetwork(raw);
    if (n === network || strip(raw) === strip(network)) return c.chain || raw;
  }
  throw new WalletApiError(
    `bybit: сеть ${network} не найдена для ${asset}`,
  );
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chain = await resolveChainRaw(creds, asset, network);
  const result = (await bybitRequest(
    creds,
    "GET",
    "/v5/asset/deposit/query-address",
    { coin: asset.toUpperCase(), chainType: chain },
  )) as {
    coin?: string;
    chains?: Array<{
      chain?: string;
      chainType?: string;
      addressDeposit?: string;
      tagDeposit?: string;
    }>;
  };
  const hit =
    result.chains?.find((c) => (c.chain || c.chainType) === chain) ??
    result.chains?.[0];
  const address = hit?.addressDeposit?.trim() ?? "";
  if (!address) {
    throw new WalletApiError(`bybit: нет deposit address ${asset}/${network}`);
  }
  return {
    exchange: "bybit",
    asset: asset.toUpperCase(),
    network,
    networkRaw: hit?.chain || chain,
    address,
    tag: hit?.tagDeposit?.trim() || null,
  };
}

/** Funding wallet cash available to move into UTA (unified trading). */
async function fundTransferBalance(
  creds: WalletCreds,
  coin: string,
): Promise<number> {
  const result = (await bybitRequest(
    creds,
    "GET",
    "/v5/asset/transfer/query-account-coins-balance",
    { accountType: "FUND", coin: coin.toUpperCase() },
  )) as {
    balance?: Array<{ coin?: string; transferBalance?: string; walletBalance?: string }>;
  };
  const row = (result.balance ?? []).find(
    (b) => (b.coin ?? "").toUpperCase() === coin.toUpperCase(),
  );
  return Math.max(
    0,
    Number(row?.transferBalance ?? row?.walletBalance ?? 0) || 0,
  );
}

async function utaTransferBalance(
  creds: WalletCreds,
  coin: string,
): Promise<number> {
  const result = (await bybitRequest(
    creds,
    "GET",
    "/v5/asset/transfer/query-account-coins-balance",
    { accountType: "UNIFIED", coin: coin.toUpperCase() },
  )) as {
    balance?: Array<{ coin?: string; transferBalance?: string; walletBalance?: string }>;
  };
  const row = (result.balance ?? []).find(
    (b) => (b.coin ?? "").toUpperCase() === coin.toUpperCase(),
  );
  return Math.max(
    0,
    Number(row?.transferBalance ?? row?.walletBalance ?? 0) || 0,
  );
}

/**
 * Withdraw create uses accountType=UTA. If cash sits in FUND (common after
 * deposits), move enough FUND→UNIFIED first so equalize/rails do not 131001.
 */
async function ensureUtaBalanceForWithdraw(
  creds: WalletCreds,
  coin: string,
  need: number,
): Promise<void> {
  const uta = await utaTransferBalance(creds, coin);
  if (uta + 1e-9 >= need) return;
  const fund = await fundTransferBalance(creds, coin);
  const gap = need - uta;
  // Leave dust in FUND; move only what we need (+tiny buffer).
  const move = Math.min(fund, Math.floor((gap + 0.05) * 1e6) / 1e6);
  if (!(move > 0.01)) {
    throw new WalletApiError(
      `bybit: UTA ${coin} ${uta} < need ${need}; FUND ${fund} too low to top up`,
    );
  }
  await bybitRequest(creds, "POST", "/v5/asset/transfer/inter-transfer", {}, {
    transferId: crypto.randomUUID(),
    coin: coin.toUpperCase(),
    amount: String(move),
    fromAccountType: "FUND",
    toAccountType: "UNIFIED",
  });
}

export async function withdrawUsdt(
  creds: WalletCreds,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const chain = req.networkRaw || (await resolveChainRaw(creds, req.asset, req.network));
  const amount = Number(req.amount.toFixed(6));
  await ensureUtaBalanceForWithdraw(creds, req.asset, amount);
  const body: Record<string, unknown> = {
    coin: req.asset.toUpperCase(),
    chain,
    address: req.address,
    amount: String(amount),
    timestamp: Date.now(),
    forceChain: 1,
    accountType: "UTA",
    feeType: 1,
  };
  if (req.tag) body.tag = req.tag;
  if (req.clientRequestId) body.requestId = req.clientRequestId.slice(0, 32);

  const result = (await bybitRequest(
    creds,
    "POST",
    "/v5/asset/withdraw/create",
    {},
    body,
  )) as { id?: string };
  const id = String(result.id ?? "");
  if (!id) throw new WalletApiError("bybit: withdraw id missing");
  return {
    exchange: "bybit",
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
  const result = (await bybitRequest(
    creds,
    "GET",
    "/v5/asset/withdraw/query-record",
    { withdrawID: withdrawId, limit: "1" },
  )) as {
    rows?: Array<{
      withdrawId?: string;
      status?: string | number;
      txID?: string;
    }>;
  };
  const row = result.rows?.[0];
  if (!row) {
    return {
      withdrawId,
      status: "unknown",
      rawStatus: "not_found",
      txId: null,
    };
  }
  // Bybit: 0 SecurityCheck … 3 success, 4 CancelByUser, 5 Reject, 6 Processing …
  const code = String(row.status ?? "");
  let status: WithdrawStatus["status"] = "pending";
  if (code === "3" || code === "success" || /success/i.test(code)) {
    status = "success";
  } else if (
    code === "4" ||
    code === "5" ||
    /reject|cancel|fail/i.test(code)
  ) {
    status = "failed";
  }
  return {
    withdrawId: String(row.withdrawId ?? withdrawId),
    status,
    rawStatus: code,
    txId: row.txID ? String(row.txID) : null,
  };
}
