import type { ExchangeId } from "@cad/shared";
import type pg from "pg";
import { decryptSecret } from "./crypto.js";

export type Creds = {
  exchange: ExchangeId;
  apiKey: string;
  apiSecret: string;
  passphrase: string | null;
};

export async function loadCredentials(
  db: pg.Pool,
  masterKey: string,
): Promise<Map<ExchangeId, Creds>> {
  const map = new Map<ExchangeId, Creds>();
  try {
    const { rows } = await db.query<{
      exchange: ExchangeId;
      api_key_enc: string;
      api_secret_enc: string;
      passphrase_enc: string | null;
    }>(
      `SELECT exchange, api_key_enc, api_secret_enc, passphrase_enc
       FROM exchange_credentials
       WHERE label = 'default'`,
    );
    for (const r of rows) {
      try {
        map.set(r.exchange, {
          exchange: r.exchange,
          apiKey: decryptSecret(r.api_key_enc, masterKey),
          apiSecret: decryptSecret(r.api_secret_enc, masterKey),
          passphrase: r.passphrase_enc
            ? decryptSecret(r.passphrase_enc, masterKey)
            : null,
        });
      } catch (err) {
        console.warn(
          `[balance] cannot decrypt credentials for ${r.exchange}`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  } catch (err) {
    console.warn(
      "[balance] credentials table unavailable",
      err instanceof Error ? err.message : err,
    );
  }
  return map;
}
