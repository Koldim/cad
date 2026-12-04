import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import { hmacSha256 } from "../crypto.js";
import type { FetchNetworksResult } from "./types.js";

const BINGX_BASE = "https://open-api.bingx.com";

type BingxNetwork = {
  name?: string;
  network?: string;
  depositEnable?: boolean;
  withdrawEnable?: boolean;
  withdrawFee?: number | string;
  withdrawMin?: number | string;
};

type BingxCoin = {
  coin?: string;
  name?: string;
  networkList?: BingxNetwork[];
};

type BingxResp = {
  code?: number;
  msg?: string;
  data?: BingxCoin[];
};

/** Capital config — requires X-BX-APIKEY + signature. */
export async function fetchBingxAll(
  assets: string[],
  creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  if (!creds) {
    throw new Error("bingx capital/config requires API key (paste in Admin)");
  }

  const want = new Set(assets.map((a) => a.toUpperCase()));
  const path = "/openApi/wallets/v1/capital/config/getall";
  const ts = Date.now().toString();
  const params = `timestamp=${ts}`;
  const sign = hmacSha256(creds.apiSecret, params);
  const res = await fetch(`${BINGX_BASE}${path}?${params}&signature=${sign}`, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: "application/json",
      "X-BX-APIKEY": creds.apiKey,
    },
  });
  if (!res.ok) throw new Error(`bingx capital HTTP ${res.status}`);
  const body = (await res.json()) as BingxResp;
  if (body.code != null && body.code !== 0) {
    throw new Error(`bingx capital: ${body.msg ?? body.code}`);
  }

  const out = new Map<string, FetchNetworksResult>();
  for (const row of body.data ?? []) {
    const a = (row.coin ?? row.name ?? "").toUpperCase();
    if (!want.has(a) || !row.networkList?.length) continue;
    const networks: WalletNetworkStatus[] = row.networkList.map((n) => {
      const raw = n.network || n.name || "UNKNOWN";
      const { network, network_label } = normalizeNetwork(raw);
      const fee = n.withdrawFee != null ? Number(n.withdrawFee) : null;
      const min = n.withdrawMin != null ? Number(n.withdrawMin) : null;
      return {
        network,
        network_raw: raw,
        network_label,
        deposit_enabled: n.depositEnable !== false,
        withdraw_enabled: n.withdrawEnable !== false,
        withdraw_fee: Number.isFinite(fee as number) ? fee : null,
        withdraw_min: Number.isFinite(min as number) ? min : null,
      };
    });
    out.set(a, { exchange: "bingx", asset: a, networks, mode: "live" });
  }
  return out;
}
