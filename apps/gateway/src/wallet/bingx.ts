import { normalizeNetwork } from "@cad/shared";
import { hmacSha256 } from "../crypto.js";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

const BASE = "https://open-api.bingx.com";

async function bingxRequest(
  creds: WalletCreds,
  method: "GET" | "POST",
  path: string,
  params: Record<string, string> = {},
): Promise<unknown> {
  const ts = Date.now().toString();
  const all: Record<string, string> = { ...params, timestamp: ts };
  const qs = Object.keys(all)
    .sort()
    .map((k) => `${k}=${all[k]!}`)
    .join("&");
  const sign = hmacSha256(creds.apiSecret, qs);
  const url = `${BASE}${path}?${qs}&signature=${sign}`;
  const res = await fetch(url, {
    method,
    headers: {
      "X-BX-APIKEY": creds.apiKey,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: { code?: number; msg?: string; data?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new WalletApiError(`bingx HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (json.code != null && json.code !== 0)) {
    throw new WalletApiError(
      `bingx ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      json.code,
    );
  }
  return json.data;
}

export async function resolveChainRaw(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const data = (await bingxRequest(
    creds,
    "GET",
    "/openApi/wallets/v1/capital/config/getall",
  )) as Array<{
    coin?: string;
    networkList?: Array<{ network?: string; name?: string }>;
  }>;
  const row = (data ?? []).find(
    (r) => (r.coin ?? "").toUpperCase() === asset.toUpperCase(),
  );
  for (const n of row?.networkList ?? []) {
    const raw = n.network || n.name || "";
    const { network: norm } = normalizeNetwork(raw);
    if (norm === network) return n.network || raw;
  }
  throw new WalletApiError(`bingx: сеть ${network} не найдена для ${asset}`);
}

type BingxDepositRow = {
  address?: string;
  addressWithPrefix?: string;
  tag?: string;
  network?: string;
};

/** BingX returns either a flat row or `{ data: DepositRow[], total }`. */
function pickBingxDeposit(
  raw: unknown,
  chain: string,
): BingxDepositRow | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as BingxDepositRow & { data?: BingxDepositRow[] };
  if (typeof obj.address === "string" && obj.address.trim()) return obj;
  const rows = Array.isArray(obj.data) ? obj.data : [];
  const chainU = chain.toUpperCase();
  const match =
    rows.find((r) => (r.network ?? "").toUpperCase() === chainU) ?? rows[0];
  return match ?? null;
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const chain = await resolveChainRaw(creds, asset, network);
  const raw = await bingxRequest(
    creds,
    "GET",
    "/openApi/wallets/v1/capital/deposit/address",
    { coin: asset.toUpperCase(), network: chain },
  );
  const row = pickBingxDeposit(raw, chain);
  const address = (row?.addressWithPrefix ?? row?.address ?? "").trim();
  if (!address) {
    throw new WalletApiError(`bingx: нет deposit address ${asset}/${network}`);
  }
  return {
    exchange: "bingx",
    asset: asset.toUpperCase(),
    network,
    networkRaw: row?.network || chain,
    address,
    tag: row?.tag?.trim() || null,
  };
}

export async function withdrawUsdt(
  creds: WalletCreds,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const chain =
    req.networkRaw || (await resolveChainRaw(creds, req.asset, req.network));
  const amount = Number(req.amount.toFixed(6));
  const params: Record<string, string> = {
    coin: req.asset.toUpperCase(),
    address: req.address,
    amount: String(amount),
    network: chain,
    walletType: "1",
  };
  if (req.tag) params.addressTag = req.tag;

  const data = (await bingxRequest(
    creds,
    "POST",
    "/openApi/wallets/v1/capital/withdraw/apply",
    params,
  )) as { id?: string | number; withdrawOrderId?: string };
  const id = String(data?.id ?? data?.withdrawOrderId ?? "");
  if (!id) throw new WalletApiError("bingx: withdraw id missing");
  return {
    exchange: "bingx",
    withdrawId: id,
    status: "pending",
    amount,
    fee: null,
    txId: null,
  };
}

/**
 * Move USDT (or other asset) from Fund → Spot so spot market buy can spend it.
 * BingX (post 2025 spot-account split): POST /openApi/api/asset/v1/transfer
 * NOTE: `/wallets/.../innerTransfer/apply` is P2P to another UID — wrong API
 * (returns receiveUid null).
 */
export async function transferFundToSpot(
  creds: WalletCreds,
  params: { asset: string; amount: number },
): Promise<void> {
  const amount = Number(params.amount.toFixed(8));
  if (!(amount > 0)) return;
  await bingxRequest(creds, "POST", "/openApi/api/asset/v1/transfer", {
    asset: params.asset.toUpperCase(),
    amount: String(amount),
    fromAccount: "fund",
    toAccount: "spot",
  });
}

function rowsFromBalanceData(data: unknown): Array<{
  asset?: string;
  free?: string;
  available?: string;
  balance?: string;
}> {
  if (Array.isArray(data)) return data;
  if (
    data &&
    typeof data === "object" &&
    Array.isArray((data as { balances?: unknown }).balances)
  ) {
    return (data as { balances: Array<{ asset?: string; free?: string; available?: string; balance?: string }> }).balances;
  }
  if (
    data &&
    typeof data === "object" &&
    Array.isArray((data as { assets?: unknown }).assets)
  ) {
    return (data as { assets: Array<{ asset?: string; free?: string; available?: string; balance?: string }> }).assets;
  }
  return [];
}

async function freeAssetInAccount(
  creds: WalletCreds,
  account: "spot" | "fund",
  asset: string,
): Promise<number> {
  const want = asset.toUpperCase();
  if (account === "spot") {
    const data = (await bingxRequest(
      creds,
      "GET",
      "/openApi/spot/v1/account/balance",
    )) as { balances?: Array<{ asset?: string; free?: string; available?: string }> };
    const row = (data?.balances ?? []).find(
      (b) => (b.asset ?? "").toUpperCase() === want,
    );
    return Math.max(0, Number(row?.free ?? row?.available ?? 0) || 0);
  }
  const data = await bingxRequest(
    creds,
    "GET",
    "/openApi/fund/v1/account/balance",
  );
  const row = rowsFromBalanceData(data).find(
    (b) => (b.asset ?? "").toUpperCase() === want,
  );
  return Math.max(
    0,
    Number(row?.free ?? row?.available ?? row?.balance ?? 0) || 0,
  );
}

/** Ensure Spot has enough of `asset` (pull shortfall from Fund). */
export async function ensureBingxSpotAsset(
  creds: WalletCreds,
  asset: string,
  needQty: number,
): Promise<{ spotFree: number; transferred: number }> {
  const need = Math.max(0, needQty);
  const coin = asset.toUpperCase();
  const spotFree = await freeAssetInAccount(creds, "spot", coin);
  if (spotFree + 1e-8 >= need) {
    return { spotFree, transferred: 0 };
  }
  const buffer = coin === "USDT" ? 0.05 : need * 0.001;
  const shortfall = need - spotFree + buffer;
  const fundFree = await freeAssetInAccount(creds, "fund", coin);
  const transferAmt = Math.min(shortfall, fundFree);
  const minAmt = coin === "USDT" ? 0.01 : 1e-6;
  if (!(transferAmt > minAmt)) {
    throw new WalletApiError(
      `bingx: Spot ${coin} ${spotFree} < ${need}, Fund ${fundFree} — пополните Spot`,
    );
  }
  await transferFundToSpot(creds, { asset: coin, amount: transferAmt });
  const after = await freeAssetInAccount(creds, "spot", coin);
  return { spotFree: after, transferred: transferAmt };
}

/** Ensure Spot has enough USDT for a market buy (pull shortfall from Fund). */
export async function ensureBingxSpotUsdt(
  creds: WalletCreds,
  needUsdt: number,
): Promise<{ spotFree: number; transferred: number }> {
  return ensureBingxSpotAsset(creds, "USDT", needUsdt);
}

export async function getWithdrawStatus(
  creds: WalletCreds,
  withdrawId: string,
): Promise<WithdrawStatus> {
  const data = (await bingxRequest(
    creds,
    "GET",
    "/openApi/wallets/v1/capital/withdraw/history",
    { id: withdrawId },
  )) as
    | Array<{ id?: string | number; status?: number | string; txId?: string }>
    | { data?: Array<{ id?: string | number; status?: number | string; txId?: string }> };

  const list = Array.isArray(data)
    ? data
    : Array.isArray((data as { data?: unknown }).data)
      ? (data as { data: Array<{ id?: string | number; status?: number | string; txId?: string }> }).data
      : [];
  const row = list.find((r) => String(r.id) === withdrawId) ?? list[0];
  if (!row) {
    return {
      withdrawId,
      status: "unknown",
      rawStatus: "not_found",
      txId: null,
    };
  }
  // BingX: 0 Email Sent, 1 Cancelled, 2 Awaiting Approval, 3 Rejected, 4 Processing, 5 Failure, 6 Completed
  const code = String(row.status ?? "");
  let status: WithdrawStatus["status"] = "pending";
  if (code === "6") status = "success";
  else if (code === "1" || code === "3" || code === "5") status = "failed";
  return {
    withdrawId: String(row.id ?? withdrawId),
    status,
    rawStatus: code,
    txId: row.txId ? String(row.txId) : null,
  };
}
