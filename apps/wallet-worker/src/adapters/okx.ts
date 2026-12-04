import { createHmac } from "node:crypto";
import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import type { FetchNetworksResult } from "./types.js";

const OKX_BASE = "https://www.okx.com";

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

type OkxCurrency = {
  ccy?: string;
  chain?: string;
  canDep?: boolean | string;
  canWd?: boolean | string;
  minFee?: string;
  maxFee?: string;
  minWd?: string;
};

type OkxResp = {
  code?: string;
  msg?: string;
  data?: OkxCurrency[];
};

function chainWithoutCcy(ccy: string, chain: string): string {
  const prefix = `${ccy.toUpperCase()}-`;
  if (chain.toUpperCase().startsWith(prefix)) {
    return chain.slice(prefix.length);
  }
  return chain;
}

function asBool(v: boolean | string | undefined): boolean {
  if (typeof v === "boolean") return v;
  if (v == null) return true;
  return v === "true" || v === "1";
}

/** Spot currencies + chains — requires signed API key + passphrase. */
export async function fetchOkxAll(
  assets: string[],
  creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  if (!creds) {
    throw new Error("okx currencies requires API key (paste in Admin)");
  }
  const passphrase = creds.passphrase?.trim();
  if (!passphrase) {
    throw new Error("okx currencies requires passphrase (paste in Admin)");
  }

  const want = new Set(assets.map((a) => a.toUpperCase()));
  const out = new Map<string, FetchNetworksResult>();

  // OKX currencies endpoint accepts one ccy; batch by unique assets.
  for (const asset of want) {
    const path = `/api/v5/asset/currencies?ccy=${asset}`;
    const ts = new Date().toISOString();
    const method = "GET";
    const prehash = `${ts}${method}${path}`;
    const sign = hmacSha256Base64(creds.apiSecret, prehash);
    const res = await fetch(`${OKX_BASE}${path}`, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept: "application/json",
        "OK-ACCESS-KEY": creds.apiKey,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": ts,
        "OK-ACCESS-PASSPHRASE": passphrase,
        "Content-Type": "application/json",
      },
    });
    if (!res.ok) throw new Error(`okx currencies HTTP ${res.status}`);
    const body = (await res.json()) as OkxResp;
    if (body.code != null && body.code !== "0") {
      throw new Error(`okx currencies: ${body.msg ?? body.code}`);
    }

    const byAsset = new Map<string, WalletNetworkStatus[]>();
    for (const row of body.data ?? []) {
      const a = (row.ccy ?? asset).toUpperCase();
      if (!want.has(a) || !row.chain) continue;
      const raw = row.chain;
      const bare = chainWithoutCcy(a, raw);
      const { network, network_label } = normalizeNetwork(bare);
      const fee = row.minFee != null ? Number(row.minFee) : null;
      const min = row.minWd != null ? Number(row.minWd) : null;
      const list = byAsset.get(a) ?? [];
      list.push({
        network,
        network_raw: raw,
        network_label,
        deposit_enabled: asBool(row.canDep),
        withdraw_enabled: asBool(row.canWd),
        withdraw_fee: Number.isFinite(fee as number) ? fee : null,
        withdraw_min: Number.isFinite(min as number) ? min : null,
      });
      byAsset.set(a, list);
    }
    for (const [a, networks] of byAsset) {
      if (!networks.length) continue;
      out.set(a, { exchange: "okx", asset: a, networks, mode: "live" });
    }
  }
  return out;
}
