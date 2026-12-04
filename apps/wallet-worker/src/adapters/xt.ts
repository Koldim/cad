import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import type { FetchNetworksResult } from "./types.js";

const BASE = "https://sapi.xt.com";

type ChainRow = {
  chain?: string;
  depositEnabled?: boolean;
  withdrawEnabled?: boolean;
  withdrawFeeAmount?: number | string;
  withdrawMinAmount?: number | string;
};

type CurrencyRow = {
  currency?: string;
  supportChains?: ChainRow[];
};

/**
 * Public wallet support chains — no API keys required.
 * GET /v4/public/wallet/support/currency?currencies=usdt,btc
 */
export async function fetchXtAll(
  assets: string[],
  _creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  const want = [...new Set(assets.map((a) => a.toLowerCase()))];
  const out = new Map<string, FetchNetworksResult>();
  if (!want.length) return out;

  const res = await fetch(
    `${BASE}/v4/public/wallet/support/currency?currencies=${encodeURIComponent(want.join(","))}`,
    {
      signal: AbortSignal.timeout(20_000),
      headers: { accept: "application/json" },
    },
  );
  if (!res.ok) throw new Error(`xt wallet/support HTTP ${res.status}`);
  const body = (await res.json()) as {
    rc?: number;
    mc?: string;
    result?: CurrencyRow[];
  };
  if (body.rc != null && body.rc !== 0) {
    throw new Error(`xt wallet/support: ${body.mc ?? body.rc}`);
  }

  for (const coin of body.result ?? []) {
    const asset = String(coin.currency ?? "").toUpperCase();
    if (!asset || !want.includes(asset.toLowerCase())) continue;
    const networks: WalletNetworkStatus[] = [];
    for (const row of coin.supportChains ?? []) {
      const raw = String(row.chain ?? "").trim();
      if (!raw) continue;
      const { network, network_label } = normalizeNetwork(raw);
      const fee =
        row.withdrawFeeAmount != null ? Number(row.withdrawFeeAmount) : null;
      const min =
        row.withdrawMinAmount != null ? Number(row.withdrawMinAmount) : null;
      networks.push({
        network,
        network_raw: raw,
        network_label: network_label || raw,
        deposit_enabled: row.depositEnabled !== false,
        withdraw_enabled: row.withdrawEnabled !== false,
        withdraw_fee: Number.isFinite(fee as number) ? fee : null,
        withdraw_min: Number.isFinite(min as number) ? min : null,
      });
    }
    if (!networks.length) continue;
    out.set(asset, {
      exchange: "xt",
      asset,
      networks,
      mode: "live",
    });
  }
  return out;
}
