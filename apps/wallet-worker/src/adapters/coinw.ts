import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import type { FetchNetworksResult } from "./types.js";

const BASE = "https://api.coinw.com";

type CurrencyRow = {
  symbolId?: string;
  symbol?: string;
  withDraw?: string;
  recharge?: string;
  maxQty?: string;
  minQty?: string;
  chain?: string;
};

/**
 * Public returnCurrencies — no API keys required.
 * Multi-chain assets use `chain: "TRC20@ERC20@BSC@..."`; split and normalize.
 */
export async function fetchCoinwAll(
  assets: string[],
  _creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  const want = new Set(assets.map((a) => a.toUpperCase()));
  const out = new Map<string, FetchNetworksResult>();

  const res = await fetch(`${BASE}/api/v1/public?command=returnCurrencies`, {
    signal: AbortSignal.timeout(20_000),
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`coinw returnCurrencies HTTP ${res.status}`);
  const body = (await res.json()) as {
    code?: string | number;
    msg?: string;
    success?: boolean;
    data?: Record<string, CurrencyRow>;
  };
  const ok =
    String(body.code ?? "") === "200" || body.success === true;
  if (!ok) {
    throw new Error(`coinw returnCurrencies: ${body.msg ?? body.code}`);
  }

  for (const [key, coin] of Object.entries(body.data ?? {})) {
    const asset = String(coin.symbol ?? key).toUpperCase();
    if (!asset || !want.has(asset)) continue;
    const depositOk = String(coin.recharge ?? "0") === "1";
    const withdrawOk = String(coin.withDraw ?? "0") === "1";
    const min =
      coin.minQty != null ? Number(coin.minQty) : null;
    const networks: WalletNetworkStatus[] = [];
    const chains = String(coin.chain ?? "")
      .split("@")
      .map((c) => c.trim())
      .filter(Boolean);
    for (const raw of chains) {
      const { network, network_label } = normalizeNetwork(raw);
      networks.push({
        network,
        network_raw: raw,
        network_label: network_label || raw,
        deposit_enabled: depositOk,
        withdraw_enabled: withdrawOk,
        // Public catalog has min/max qty but not per-chain withdraw fee.
        withdraw_fee: null,
        withdraw_min: Number.isFinite(min as number) ? min : null,
      });
    }
    if (!networks.length) continue;
    out.set(asset, {
      exchange: "coinw",
      asset,
      networks,
      mode: "live",
    });
  }
  return out;
}
