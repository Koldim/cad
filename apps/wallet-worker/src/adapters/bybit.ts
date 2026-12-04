import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import { hmacSha256 } from "../crypto.js";
import type { FetchNetworksResult } from "./types.js";

const BYBIT_BASE = "https://api.bybit.com";

type BybitChain = {
  chain?: string;
  chainType?: string;
  chainDeposit?: string;
  chainWithdraw?: string;
  withdrawFee?: string;
  withdrawMin?: string;
};

type BybitCoinRow = {
  coin?: string;
  chains?: BybitChain[];
};

type BybitResp = {
  retCode?: number;
  retMsg?: string;
  result?: { rows?: BybitCoinRow[] };
};

/** Bulk coin info — requires signed API key (not public). */
export async function fetchBybitAll(
  assets: string[],
  creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  if (!creds) {
    throw new Error("bybit coin-info requires API key (paste in Admin)");
  }

  const want = new Set(assets.map((a) => a.toUpperCase()));
  const path = "/v5/asset/coin/query-info";
  const qs = "";
  const ts = Date.now().toString();
  const recv = "5000";
  const prehash = `${ts}${creds.apiKey}${recv}${qs}`;
  const sign = hmacSha256(creds.apiSecret, prehash);
  const res = await fetch(`${BYBIT_BASE}${path}`, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: "application/json",
      "X-BAPI-API-KEY": creds.apiKey,
      "X-BAPI-TIMESTAMP": ts,
      "X-BAPI-RECV-WINDOW": recv,
      "X-BAPI-SIGN": sign,
    },
  });
  if (!res.ok) throw new Error(`bybit coin-info HTTP ${res.status}`);
  const body = (await res.json()) as BybitResp;
  if (body.retCode !== 0) {
    throw new Error(`bybit coin-info: ${body.retMsg ?? body.retCode}`);
  }

  const out = new Map<string, FetchNetworksResult>();
  for (const row of body.result?.rows ?? []) {
    const a = (row.coin ?? "").toUpperCase();
    if (!want.has(a) || !row.chains?.length) continue;
    const networks: WalletNetworkStatus[] = row.chains.map((c) => {
      const raw = c.chain || c.chainType || "UNKNOWN";
      const { network, network_label } = normalizeNetwork(raw);
      const fee = c.withdrawFee != null ? Number(c.withdrawFee) : null;
      const min = c.withdrawMin != null ? Number(c.withdrawMin) : null;
      return {
        network,
        network_raw: raw,
        network_label,
        deposit_enabled: c.chainDeposit === "1" || c.chainDeposit === "true",
        withdraw_enabled: c.chainWithdraw === "1" || c.chainWithdraw === "true",
        withdraw_fee: Number.isFinite(fee as number) ? fee : null,
        withdraw_min: Number.isFinite(min as number) ? min : null,
      };
    });
    out.set(a, { exchange: "bybit", asset: a, networks, mode: "live" });
  }
  return out;
}
