import type { ExchangeId } from "@cad/shared";
import type pg from "pg";
import type { DepositAddress } from "./wallet/types.js";

export type AddressBookRow = {
  id: string;
  exchange: ExchangeId;
  asset: string;
  network: string;
  address: string;
  tag: string | null;
  label: string | null;
  verified_at: Date;
};

/** Upsert verified live deposit address into product address book. */
export async function upsertVerifiedAddress(
  db: pg.Pool,
  dep: DepositAddress,
  label?: string,
): Promise<AddressBookRow> {
  const { rows } = await db.query<{
    id: string;
    exchange: ExchangeId;
    asset: string;
    network: string;
    address: string;
    tag: string | null;
    label: string | null;
    verified_at: Date;
  }>(
    `INSERT INTO address_book (exchange, asset, network, address, tag, label, verified_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now(), now())
     ON CONFLICT (exchange, asset, network, address) DO UPDATE SET
       tag = EXCLUDED.tag,
       label = COALESCE(EXCLUDED.label, address_book.label),
       verified_at = now(),
       updated_at = now()
     RETURNING *`,
    [
      dep.exchange,
      dep.asset.toUpperCase(),
      dep.network,
      dep.address,
      dep.tag,
      label ?? `${dep.exchange} ${dep.asset} ${dep.network}`,
    ],
  );
  return rows[0]!;
}

export async function findVerifiedAddress(
  db: pg.Pool,
  exchange: ExchangeId,
  asset: string,
  network: string,
): Promise<AddressBookRow | null> {
  const { rows } = await db.query<AddressBookRow>(
    `SELECT id, exchange, asset, network, address, tag, label, verified_at
     FROM address_book
     WHERE exchange = $1 AND asset = $2 AND network = $3
     ORDER BY verified_at DESC
     LIMIT 1`,
    [exchange, asset.toUpperCase(), network],
  );
  return rows[0] ?? null;
}

export function maskAddress(address: string): string {
  if (address.length <= 10) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
