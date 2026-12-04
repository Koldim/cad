import type { ExchangeId, WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";

export type FetchNetworksResult = {
  exchange: ExchangeId;
  asset: string;
  networks: WalletNetworkStatus[];
  mode: "live" | "mock";
};

export type BulkFetcher = (
  assets: string[],
  creds: Creds | null,
) => Promise<Map<string, FetchNetworksResult>>;
