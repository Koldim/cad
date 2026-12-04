import { normalizeNetwork, type ExchangeId, type WalletNetworkStatus } from "@cad/shared";
import type { FetchNetworksResult } from "./types.js";

/** Deterministic mock networks so UI/routes work offline. */
const ASSET_NETS: Record<string, string[]> = {
  BTC: ["BTC", "LIGHTNING"],
  ETH: ["ETH", "ARBITRUM", "OPTIMISM", "BASE"],
  SOL: ["SOL"],
  BNB: ["BSC", "BEP20"],
  XRP: ["XRP"],
  ADA: ["ADA"],
  AVAX: ["AVAX_C"],
  DOT: ["DOT"],
  LINK: ["ETH", "ARBITRUM"],
  LTC: ["LTC"],
  TRX: ["TRX"],
  ATOM: ["ATOM"],
  NEAR: ["NEAR"],
  APT: ["APT"],
  SUI: ["SUI"],
  TON: ["TON"],
  ARB: ["ARBITRUM"],
  OP: ["OPTIMISM"],
  MATIC: ["POLYGON", "ETH"],
  DOGE: ["DOGE"],
  SHIB: ["ETH", "BSC"],
  PEPE: ["ETH"],
  UNI: ["ETH", "ARBITRUM"],
  AAVE: ["ETH", "ARBITRUM"],
};

function defaultNets(asset: string): string[] {
  return ASSET_NETS[asset] ?? ["ETH", "BSC", "ARBITRUM"];
}

export function mockNetworks(
  exchange: ExchangeId,
  asset: string,
): FetchNetworksResult {
  const a = asset.toUpperCase();
  // Force a closed withdraw on BingX for PEPE so markers are demo-visible in mock.
  const forceCloseWithdraw = exchange === "bingx" && a === "PEPE";
  // Force closed deposit on Gate for BOME.
  const forceCloseDeposit = exchange === "gate" && a === "BOME";

  const networks: WalletNetworkStatus[] = defaultNets(a).map((raw, i) => {
    const { network, network_label } = normalizeNetwork(raw);
    return {
      network,
      network_raw: raw,
      network_label,
      deposit_enabled: !(forceCloseDeposit && i === 0),
      withdraw_enabled: !(forceCloseWithdraw && i === 0),
      withdraw_fee: a === "BTC" ? 0.0002 : a === "ETH" ? 0.001 : 1,
      withdraw_min: null,
    };
  });

  return { exchange, asset: a, networks, mode: "mock" };
}
