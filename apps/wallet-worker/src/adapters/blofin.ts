import { createHmac, randomUUID } from "node:crypto";
import { normalizeNetwork, type WalletNetworkStatus } from "@cad/shared";
import type { Creds } from "../credentials.js";
import type { FetchNetworksResult } from "./types.js";

const BASE = "https://openapi.blofin.com";

function requirePassphrase(creds: Creds): string {
  const p = creds.passphrase?.trim();
  if (!p) throw new Error("blofin currencies requires passphrase (Admin)");
  return p;
}

function sign(
  secret: string,
  pathWithQuery: string,
  method: string,
  timestamp: string,
  nonce: string,
  body: string,
): string {
  const prehash = `${pathWithQuery}${method}${timestamp}${nonce}${body}`;
  const hex = createHmac("sha256", secret).update(prehash).digest("hex");
  return Buffer.from(hex, "utf8").toString("base64");
}

function codeOk(code: unknown): boolean {
  return code === "0" || code === 0;
}

type CurrencyRow = {
  currency?: string;
  chain?: string;
  withdrawFee?: string;
  withdrawMinAmount?: string;
  isDepositAvailable?: number;
  isWithdrawAvailable?: number;
};

/**
 * BloFin currencies require signed API (401 without keys) + passphrase.
 * GET /api/v1/asset/currencies
 */
export async function fetchBlofinAll(
  assets: string[],
  creds: Creds | null,
): Promise<Map<string, FetchNetworksResult>> {
  if (!creds) {
    throw new Error("blofin currencies requires API key (paste in Admin)");
  }
  const passphrase = requirePassphrase(creds);
  const want = new Set(assets.map((a) => a.toUpperCase()));
  const out = new Map<string, FetchNetworksResult>();

  const path = "/api/v1/asset/currencies";
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const signature = sign(creds.apiSecret, path, "GET", timestamp, nonce, "");
  const res = await fetch(`${BASE}${path}`, {
    signal: AbortSignal.timeout(20_000),
    headers: {
      accept: "application/json",
      "ACCESS-KEY": creds.apiKey,
      "ACCESS-SIGN": signature,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-NONCE": nonce,
      "ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) throw new Error(`blofin currencies HTTP ${res.status}`);
  const body = (await res.json()) as {
    code?: string | number;
    msg?: string;
    data?: CurrencyRow[];
  };
  if (!codeOk(body.code)) {
    throw new Error(`blofin currencies: ${body.msg ?? body.code}`);
  }

  const byAsset = new Map<string, WalletNetworkStatus[]>();
  for (const row of body.data ?? []) {
    const asset = String(row.currency ?? "").toUpperCase();
    if (!asset || !want.has(asset)) continue;
    const raw = String(row.chain ?? "").trim();
    if (!raw) continue;
    const { network, network_label } = normalizeNetwork(raw);
    const fee = row.withdrawFee != null ? Number(row.withdrawFee) : null;
    const min =
      row.withdrawMinAmount != null ? Number(row.withdrawMinAmount) : null;
    const list = byAsset.get(asset) ?? [];
    list.push({
      network,
      network_raw: raw,
      network_label: network_label || raw,
      deposit_enabled: row.isDepositAvailable !== 0,
      withdraw_enabled: row.isWithdrawAvailable !== 0,
      withdraw_fee: Number.isFinite(fee as number) ? fee : null,
      withdraw_min: Number.isFinite(min as number) ? min : null,
    });
    byAsset.set(asset, list);
  }

  for (const [asset, networks] of byAsset) {
    if (!networks.length) continue;
    out.set(asset, {
      exchange: "blofin",
      asset,
      networks,
      mode: "live",
    });
  }
  return out;
}
