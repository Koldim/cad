import type { ExchangeId } from "@cad/shared";
import type pg from "pg";
import { decryptSecret } from "../crypto.js";
import type { WalletCreds } from "./types.js";

export async function loadWalletCredentials(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
): Promise<WalletCreds | null> {
  const { rows } = await db.query<{
    exchange: ExchangeId;
    api_key_enc: string;
    api_secret_enc: string;
    passphrase_enc: string | null;
  }>(
    `SELECT exchange, api_key_enc, api_secret_enc, passphrase_enc
     FROM exchange_credentials
     WHERE exchange = $1 AND label = 'default'
     LIMIT 1`,
    [exchange],
  );
  const r = rows[0];
  if (!r) return null;
  try {
    return {
      exchange: r.exchange,
      apiKey: decryptSecret(r.api_key_enc, masterKey),
      apiSecret: decryptSecret(r.api_secret_enc, masterKey),
      passphrase: r.passphrase_enc
        ? decryptSecret(r.passphrase_enc, masterKey)
        : null,
    };
  } catch {
    return null;
  }
}
