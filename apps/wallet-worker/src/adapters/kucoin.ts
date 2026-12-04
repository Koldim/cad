import { createHmac } from "node:crypto";
import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import type { FetchNetworksResult } from "./types.js";

const BASE = "https://api.kucoin.com";

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

type ChainRow = {
  chainName?: string;
  /** Deposit/withdraw API id (trx, bsc, …). */
  chain?: string;
  chainId?: string;
  isWithdrawEnabled?: boolean;
  isDepositEnabled?: boolean;
  withdrawalMinSize?: string;
  withdrawalMinFee?: string;
};

/** Spot currencies + chains — signed API + passphrase (key version 2). */
export async function fetchKucoinAll(
  assets: string[],
  creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  if (!creds) {
    throw new Error("kucoin currencies requires API key (paste in Admin)");
  }
  const passphrase = creds.passphrase?.trim();
  if (!passphrase) {
    throw new Error("kucoin currencies requires passphrase (paste in Admin)");
  }
  const signedPass = hmacSha256Base64(creds.apiSecret, passphrase);
  const want = new Set(assets.map((a) => a.toUpperCase()));
  const out = new Map<string, FetchNetworksResult>();

  for (const asset of want) {
    const path = `/api/v3/currencies/${encodeURIComponent(asset)}`;
    const ts = Date.now().toString();
    const method = "GET";
    const prehash = `${ts}${method}${path}`;
    const sign = hmacSha256Base64(creds.apiSecret, prehash);
    const res = await fetch(`${BASE}${path}`, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept: "application/json",
        "KC-API-KEY": creds.apiKey,
        "KC-API-SIGN": sign,
        "KC-API-TIMESTAMP": ts,
        "KC-API-PASSPHRASE": signedPass,
        "KC-API-KEY-VERSION": "2",
        "Content-Type": "application/json",
      },
    });
    if (!res.ok) {
      // Skip missing/delisted tickers without failing the whole exchange poll.
      if (res.status === 404 || res.status === 400) continue;
      throw new Error(`kucoin currencies HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      code?: string;
      msg?: string;
      data?: { currency?: string; chains?: ChainRow[] };
    };
    if (body.code != null && body.code !== "200000") {
      const msg = String(body.msg ?? body.code);
      // e.g. "TON currency does not exist" — not listed on KuCoin spot.
      if (/does not exist|not found|currency/i.test(msg)) continue;
      throw new Error(`kucoin currencies: ${msg}`);
    }

    const networks: WalletNetworkStatus[] = [];
    for (const row of body.data?.chains ?? []) {
      const apiId = String(row.chainId ?? row.chain ?? "").trim();
      const label = String(row.chainName ?? apiId).trim();
      if (!apiId && !label) continue;
      const { network, network_label } = normalizeNetwork(label || apiId);
      const fee =
        row.withdrawalMinFee != null ? Number(row.withdrawalMinFee) : null;
      const min =
        row.withdrawalMinSize != null ? Number(row.withdrawalMinSize) : null;
      networks.push({
        network,
        // Prefer API chain id so deposit/withdraw calls succeed.
        network_raw: apiId || label,
        network_label: network_label || label,
        deposit_enabled: row.isDepositEnabled !== false,
        withdraw_enabled: row.isWithdrawEnabled !== false,
        withdraw_fee: Number.isFinite(fee as number) ? fee : null,
        withdraw_min: Number.isFinite(min as number) ? min : null,
      });
    }
    if (!networks.length) continue;
    out.set(asset, {
      exchange: "kucoin",
      asset,
      networks,
      mode: "live",
    });
  }
  return out;
}
