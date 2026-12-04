import { createHash } from "node:crypto";
import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import { hmacSha512 } from "../crypto.js";
import type { FetchNetworksResult } from "./types.js";

const GATE_BASE = "https://api.gateio.ws/api/v4";

type GateChain = {
  name?: string;
  withdraw_disabled?: boolean;
  deposit_disabled?: boolean;
};

type GateCurrency = {
  currency?: string;
  chains?: GateChain[];
  chain?: string;
  withdraw_disabled?: boolean;
  deposit_disabled?: boolean;
};

type GateWithdrawStatus = {
  currency?: string;
  name?: string;
  /** Legacy single fee (often not per-chain). */
  withdraw_fix?: string;
  /** Per-chain fixed fees, e.g. {"ETH":"15","ARBEVM":"0.1"}. */
  withdraw_fix_on_chains?: Record<string, string>;
};

/** Bulk-fetch Gate spot currencies (public) + withdraw fees (signed when keys present). */
export async function fetchGateAll(
  assets: string[],
  creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  const want = new Set(assets.map((a) => a.toUpperCase()));
  const res = await fetch(`${GATE_BASE}/spot/currencies`, {
    signal: AbortSignal.timeout(15_000),
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`gate currencies HTTP ${res.status}`);
  const body = (await res.json()) as GateCurrency[];
  const feeByAssetChain = await fetchGateFeesBulk(creds).catch(
    () => new Map<string, number>(),
  );

  const out = new Map<string, FetchNetworksResult>();
  for (const row of body) {
    const a = (row.currency ?? "").toUpperCase();
    if (!want.has(a)) continue;
    const chains = row.chains?.length
      ? row.chains
      : row.chain
        ? [
            {
              name: row.chain,
              withdraw_disabled: row.withdraw_disabled,
              deposit_disabled: row.deposit_disabled,
            },
          ]
        : [];
    if (!chains.length) continue;

    const networks: WalletNetworkStatus[] = chains.map((c) => {
      const raw = c.name || row.chain || "UNKNOWN";
      const { network, network_label } = normalizeNetwork(raw);
      const feeKey = `${a}:${raw.toUpperCase()}`;
      const fee =
        feeByAssetChain.get(feeKey) ??
        feeByAssetChain.get(`${a}:${network.toUpperCase()}`) ??
        feeByAssetChain.get(`${a}:*`) ??
        null;
      return {
        network,
        network_raw: raw,
        network_label,
        deposit_enabled: !(c.deposit_disabled ?? row.deposit_disabled ?? false),
        withdraw_enabled: !(
          c.withdraw_disabled ??
          row.withdraw_disabled ??
          false
        ),
        withdraw_fee: fee,
        withdraw_min: null,
      };
    });
    out.set(a, { exchange: "gate", asset: a, networks, mode: "live" });
  }
  return out;
}

async function fetchGateFeesBulk(
  creds: Creds | null,
): Promise<Map<string, number>> {
  const path = "/api/v4/wallet/withdraw_status";
  const headers: Record<string, string> = { accept: "application/json" };
  if (creds) {
    const ts = Math.floor(Date.now() / 1000).toString();
    const bodySha = createHash("sha512").update("").digest("hex");
    const signPayload = `GET\n${path}\n\n${bodySha}\n${ts}`;
    const sign = hmacSha512(creds.apiSecret, signPayload);
    headers.KEY = creds.apiKey;
    headers.Timestamp = ts;
    headers.SIGN = sign;
  }
  const res = await fetch(`https://api.gateio.ws${path}`, {
    signal: AbortSignal.timeout(12_000),
    headers,
  });
  if (!res.ok) return new Map();
  const body = (await res.json()) as GateWithdrawStatus[];
  const map = new Map<string, number>();
  if (!Array.isArray(body)) return map;
  for (const row of body) {
    const asset = (row.currency ?? "").toUpperCase();
    if (!asset) continue;
    const onChains = row.withdraw_fix_on_chains;
    let added = false;
    if (onChains && typeof onChains === "object") {
      for (const [chain, feeStr] of Object.entries(onChains)) {
        const fee = Number(feeStr);
        if (!Number.isFinite(fee)) continue;
        const chainKey = chain.toUpperCase();
        map.set(`${asset}:${chainKey}`, fee);
        // Also index by normalizeNetwork so wallet lookups by CAD network hit.
        const { network } = normalizeNetwork(chain);
        if (network && network.toUpperCase() !== chainKey) {
          map.set(`${asset}:${network.toUpperCase()}`, fee);
        }
        added = true;
      }
    }
    // Fallback: top-level withdraw_fix only when no per-chain map.
    if (!added) {
      const fee = Number(row.withdraw_fix);
      if (Number.isFinite(fee)) {
        map.set(`${asset}:*`, fee);
      }
    }
  }
  return map;
}
