import { createHash } from "node:crypto";
import { normalizeNetwork } from "@cad/shared";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

const BASE = "https://api.coinw.com";
const PRIVATE = "/api/v1/private?command=";

function md5Upper(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex").toUpperCase();
}

function signParams(
  apiKey: string,
  secretKey: string,
  params: Record<string, string>,
): { sign: string; withKey: Record<string, string> } {
  const withKey: Record<string, string> = { ...params, api_key: apiKey };
  const sorted = Object.keys(withKey).sort();
  const body =
    sorted.map((k) => `${k}=${withKey[k]}`).join("&") +
    `&secret_key=${secretKey}`;
  return { sign: md5Upper(body), withKey };
}

async function coinwPrivate(
  creds: WalletCreds,
  command: string,
  params: Record<string, string> = {},
): Promise<unknown> {
  const { sign, withKey } = signParams(creds.apiKey, creds.apiSecret, params);
  const qs = Object.keys(withKey)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(withKey[k]!)}`)
    .join("&");
  const url = `${BASE}${PRIVATE}${encodeURIComponent(command)}&sign=${sign}&${qs}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "",
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: {
    code?: string | number;
    msg?: string;
    success?: boolean;
    data?: unknown;
  };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new WalletApiError(
      `coinw HTTP ${res.status}: ${text.slice(0, 200)}`,
    );
  }
  const ok =
    (String(json.code ?? "") === "200" || json.success === true) &&
    res.ok;
  if (!ok) {
    throw new WalletApiError(
      `coinw ${json.code ?? res.status}: ${json.msg ?? text.slice(0, 200)}`,
      String(json.code ?? res.status),
    );
  }
  return json.data;
}

function strip(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type CurrencyRow = {
  symbolId?: string;
  symbol?: string;
  withDraw?: string;
  recharge?: string;
  maxQty?: string;
  minQty?: string;
  chain?: string;
};

let currencyCache: { at: number; map: Record<string, CurrencyRow> } | null =
  null;

async function loadCurrencies(): Promise<Record<string, CurrencyRow>> {
  if (currencyCache && Date.now() - currencyCache.at < 60_000) {
    return currencyCache.map;
  }
  const res = await fetch(
    `${BASE}/api/v1/public?command=returnCurrencies`,
    { signal: AbortSignal.timeout(20_000) },
  );
  const json = (await res.json()) as {
    code?: string | number;
    success?: boolean;
    data?: Record<string, CurrencyRow>;
  };
  const ok =
    String(json.code ?? "") === "200" || json.success === true;
  if (!res.ok || !ok || !json.data) {
    throw new WalletApiError("coinw: returnCurrencies failed");
  }
  currencyCache = { at: Date.now(), map: json.data };
  return json.data;
}

function chainList(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split("@")
    .map((c) => c.trim())
    .filter(Boolean);
}

/** Resolve CoinW chain label (e.g. TRC20, Arbitrum) for CAD network id. */
export async function resolveNetworkRaw(
  _creds: WalletCreds,
  asset: string,
  network: string,
): Promise<string> {
  const ccy = asset.toUpperCase();
  const map = await loadCurrencies();
  const row = map[ccy];
  const chains = chainList(row?.chain);
  for (const raw of chains) {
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
  throw new WalletApiError(`coinw: сеть ${network} не найдена для ${asset}`);
}

async function resolveSymbolId(asset: string): Promise<string> {
  const map = await loadCurrencies();
  const row = map[asset.toUpperCase()];
  const id = String(row?.symbolId ?? "").trim();
  if (!id) throw new WalletApiError(`coinw: symbolId не найден для ${asset}`);
  return id;
}

export async function getDepositAddress(
  creds: WalletCreds,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const net = await resolveNetworkRaw(creds, asset, network);
  const ccy = asset.toUpperCase();
  const symbolId = await resolveSymbolId(ccy);
  const data = (await coinwPrivate(creds, "returnDepositAddresses", {
    symbolId,
    chain: net,
  })) as
    | {
        address?: string | number;
        memo?: string;
        chainName?: string;
        chain?: string;
      }
    | Array<{
        address?: string | number;
        memo?: string;
        chainName?: string;
        chain?: string;
      }>
    | null;
  const row = Array.isArray(data) ? (data[0] ?? null) : data;
  const address = String(row?.address ?? "").trim();
  if (!address) {
    throw new WalletApiError(`coinw: нет deposit address ${asset}/${network}`);
  }
  return {
    exchange: "coinw",
    asset: ccy,
    network,
    networkRaw: String(row?.chainName ?? row?.chain ?? net),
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
  const memo = (req.tag ?? "").trim() || "None";
  const data = await coinwPrivate(creds, "doWithdraw", {
    memo,
    type: "ordinary_withdraw",
    amount: String(amount),
    currency: req.asset.toUpperCase(),
    address: req.address,
    chain: network,
    // Docs mark innerToType required; unused for on-chain ordinary_withdraw.
    innerToType: "1",
  });
  const id =
    typeof data === "string" || typeof data === "number"
      ? String(data)
      : String(
          (data as { depositNumber?: string | number } | null)?.depositNumber ??
            "",
        );
  if (!id) throw new WalletApiError("coinw: withdraw id missing");
  return {
    exchange: "coinw",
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
  // History requires a currency list; probe common stables + leave id match.
  const data = (await coinwPrivate(creds, "returnDepositsWithdrawals", {
    symbol: "USDT,BTC,ETH",
  })) as Array<Record<string, unknown>> | null;
  const list = Array.isArray(data) ? data : [];
  const row =
    list.find((r) => String(r.depositNumber ?? "") === withdrawId) ?? null;
  const raw = String(row?.status ?? "");
  let status: WithdrawStatus["status"] = "pending";
  // 1 waiting, 3 success, 4 cancelled
  if (raw === "3") status = "success";
  if (raw === "4") status = "failed";
  return {
    withdrawId: String(row?.depositNumber ?? withdrawId),
    status,
    rawStatus: raw || "unknown",
    txId: row?.txid ? String(row.txid) : null,
  };
}
