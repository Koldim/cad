import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import type { FetchNetworksResult } from "./types.js";

const BASE = "https://openapi.bitunix.com";

type NetRow = {
  name?: string;
  network?: string;
  chain?: string;
  withdrawFee?: string | number;
  withdrawMin?: string | number;
  depositOpen?: number;
  withdrawOpen?: number;
  isOpen?: number;
  isShow?: number;
};

type CoinRow = {
  name?: string;
  depositOpen?: number;
  withdrawOpen?: number;
  networks?: NetRow[];
};

/**
 * Public coin/network catalog — no API keys required.
 * Bitunix labels look like "Tron (TRC-20)"; normalizeNetwork maps to CAD ids.
 */
export async function fetchBitunixAll(
  assets: string[],
  _creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  const want = new Set(assets.map((a) => a.toUpperCase()));
  const out = new Map<string, FetchNetworksResult>();

  const res = await fetch(
    `${BASE}/api/spot/v1/common/coin/coin_network/list`,
    {
      signal: AbortSignal.timeout(20_000),
      headers: { accept: "application/json" },
    },
  );
  if (!res.ok) throw new Error(`bitunix coin_network HTTP ${res.status}`);
  const body = (await res.json()) as {
    code?: string | number;
    msg?: string;
    data?: CoinRow[];
  };
  if (body.code != null && String(body.code) !== "0") {
    throw new Error(`bitunix coin_network: ${body.msg ?? body.code}`);
  }

  for (const coin of body.data ?? []) {
    const asset = String(coin.name ?? "").toUpperCase();
    if (!asset || !want.has(asset)) continue;
    const networks: WalletNetworkStatus[] = [];
    for (const row of coin.networks ?? []) {
      const raw = String(row.network ?? row.name ?? row.chain ?? "").trim();
      if (!raw) continue;
      const { network, network_label } = normalizeNetwork(raw);
      const fee =
        row.withdrawFee != null ? Number(row.withdrawFee) : null;
      const min =
        row.withdrawMin != null ? Number(row.withdrawMin) : null;
      const depositOk =
        row.depositOpen !== 0 &&
        coin.depositOpen !== 0 &&
        row.isOpen !== 0;
      const withdrawOk =
        row.withdrawOpen !== 0 &&
        coin.withdrawOpen !== 0 &&
        row.isOpen !== 0;
      networks.push({
        network,
        network_raw: raw,
        network_label: network_label || raw,
        deposit_enabled: depositOk,
        withdraw_enabled: withdrawOk,
        withdraw_fee: Number.isFinite(fee as number) ? fee : null,
        withdraw_min: Number.isFinite(min as number) ? min : null,
      });
    }
    if (!networks.length) continue;
    out.set(asset, {
      exchange: "bitunix",
      asset,
      networks,
      mode: "live",
    });
  }
  return out;
}
