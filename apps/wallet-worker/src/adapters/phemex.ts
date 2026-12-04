import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import type { FetchNetworksResult } from "./types.js";

const BASE = "https://api.phemex.com";

type ChainRow = {
  currencyName?: string;
  chainName?: string;
  displayName?: string;
  displayNetwork?: string;
  inUse?: boolean;
  permanentlyClosed?: number;
};

/**
 * Public chain-settings per currency — no API keys required.
 */
export async function fetchPhemexAll(
  assets: string[],
  _creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  const want = [...new Set(assets.map((a) => a.toUpperCase()))];
  const out = new Map<string, FetchNetworksResult>();

  await Promise.all(
    want.map(async (asset) => {
      try {
        const res = await fetch(
          `${BASE}/exchange/public/cfg/chain-settings?currency=${encodeURIComponent(asset)}`,
          {
            signal: AbortSignal.timeout(20_000),
            headers: { accept: "application/json" },
          },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as {
          code?: number;
          msg?: string;
          data?: Record<string, ChainRow[]> | ChainRow[];
        };
        if (body.code != null && body.code !== 0) {
          throw new Error(body.msg ?? String(body.code));
        }
        let rows: ChainRow[] = [];
        if (Array.isArray(body.data)) {
          rows = body.data;
        } else if (body.data && typeof body.data === "object") {
          rows =
            body.data[asset] ??
            body.data[asset.toUpperCase()] ??
            Object.values(body.data)[0] ??
            [];
        }
        const networks: WalletNetworkStatus[] = [];
        for (const row of rows) {
          if (row.permanentlyClosed === 1) continue;
          const raw = String(
            row.displayName ?? row.chainName ?? row.displayNetwork ?? "",
          ).trim();
          if (!raw) continue;
          const { network, network_label } = normalizeNetwork(raw);
          const enabled = row.inUse !== false;
          networks.push({
            network,
            network_raw: String(row.chainName ?? raw),
            network_label: network_label || raw,
            deposit_enabled: enabled,
            withdraw_enabled: enabled,
            withdraw_fee: null,
            withdraw_min: null,
          });
        }
        if (!networks.length) return;
        out.set(asset, {
          exchange: "phemex",
          asset,
          networks,
          mode: "live",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[phemex] chain-settings ${asset}: ${msg}`);
      }
    }),
  );

  return out;
}
