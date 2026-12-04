import type { ExchangeId } from "@cad/shared";
import type pg from "pg";

export type WithdrawAllowlistRow = {
  id: string;
  source_exchange: ExchangeId;
  dest_exchange: ExchangeId;
  asset: string;
  network: string;
  dest_address: string;
  /** Deposit memo/tag on dest (INJ/XRP/…). Null when chain has none. */
  dest_tag: string | null;
  note: string | null;
  created_at: Date;
};

const ALLOWLIST_COLS =
  `id, source_exchange, dest_exchange, asset, network, dest_address,
   dest_tag, note, created_at`;

export async function findWithdrawAllowlist(
  db: pg.Pool,
  params: {
    source: ExchangeId;
    dest: ExchangeId;
    asset: string;
    network: string;
    destAddress: string;
  },
): Promise<WithdrawAllowlistRow | null> {
  const { rows } = await db.query<WithdrawAllowlistRow>(
    `SELECT ${ALLOWLIST_COLS}
     FROM withdraw_route_allowlist
     WHERE source_exchange = $1
       AND dest_exchange = $2
       AND asset = $3
       AND network = $4
       AND lower(dest_address) = lower($5)
     LIMIT 1`,
    [
      params.source,
      params.dest,
      params.asset.toUpperCase(),
      params.network,
      params.destAddress.trim(),
    ],
  );
  return rows[0] ?? null;
}

export async function upsertWithdrawAllowlist(
  db: pg.Pool,
  params: {
    source: ExchangeId;
    dest: ExchangeId;
    asset: string;
    network: string;
    destAddress: string;
    destTag?: string | null;
    note?: string | null;
  },
): Promise<WithdrawAllowlistRow> {
  const tag =
    params.destTag != null && String(params.destTag).trim() !== ""
      ? String(params.destTag).trim()
      : null;
  const { rows } = await db.query<WithdrawAllowlistRow>(
    `INSERT INTO withdraw_route_allowlist
       (source_exchange, dest_exchange, asset, network, dest_address, dest_tag, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (source_exchange, dest_exchange, asset, network, dest_address)
     DO UPDATE SET
       note = COALESCE(EXCLUDED.note, withdraw_route_allowlist.note),
       dest_tag = COALESCE(EXCLUDED.dest_tag, withdraw_route_allowlist.dest_tag)
     RETURNING ${ALLOWLIST_COLS}`,
    [
      params.source,
      params.dest,
      params.asset.toUpperCase(),
      params.network,
      params.destAddress.trim(),
      tag,
      params.note ?? null,
    ],
  );
  return rows[0]!;
}

export async function listWithdrawAllowlist(
  db: pg.Pool,
): Promise<WithdrawAllowlistRow[]> {
  const { rows } = await db.query<WithdrawAllowlistRow>(
    `SELECT ${ALLOWLIST_COLS}
     FROM withdraw_route_allowlist
     ORDER BY created_at DESC`,
  );
  return rows;
}

/**
 * Dest addresses that still need CEX whitelist on source (not yet proven).
 * Operator UI: add_on = source_exchange, address = dest_address.
 */
export async function listPendingCexWhitelist(
  db: pg.Pool,
): Promise<
  Array<{
    id: string;
    add_on: ExchangeId;
    /** Dest venue the deposit address belongs to */
    dest: ExchangeId;
    asset: string;
    network: string;
    address: string;
    tag: string | null;
  }>
> {
  const { rows } = await db.query<WithdrawAllowlistRow>(
    `SELECT ${ALLOWLIST_COLS}
     FROM withdraw_route_allowlist
     WHERE note IS NULL
        OR (
          note NOT ILIKE '%learned from%'
          AND note NOT ILIKE '%seeded from completed%'
          AND note NOT ILIKE '%operator confirmed%'
        )
     ORDER BY created_at DESC
     LIMIT 2000`,
  );
  return rows
    .filter((r) => isPlausibleDepositAddress(r.dest_address))
    .map((r) => ({
      id: r.id,
      add_on: r.source_exchange,
      dest: r.dest_exchange,
      asset: r.asset,
      network: r.network,
      address: r.dest_address,
      tag: r.dest_tag ?? null,
    }));
}

/** Reject CEX UI placeholders / empty junk before showing or storing. */
export function isPlausibleDepositAddress(address: string): boolean {
  const a = (address ?? "").trim();
  if (a.length < 8) return false;
  if (/\s/.test(a)) return false;
  if (/being generated|please wait|refresh this page|generating/i.test(a)) {
    return false;
  }
  return true;
}

/** Soft ack: mark route proven for Learning without resetting Armed/session. */
export async function markWithdrawAllowlistOperatorConfirmed(
  db: pg.Pool,
  id: string,
): Promise<WithdrawAllowlistRow | null> {
  const { rows } = await db.query<WithdrawAllowlistRow>(
    `UPDATE withdraw_route_allowlist
     SET note = CASE
       WHEN note IS NULL OR btrim(note) = '' THEN 'operator confirmed'
       WHEN note ILIKE '%operator confirmed%' THEN note
       ELSE note || ' · operator confirmed'
     END
     WHERE id = $1
     RETURNING *`,
    [id],
  );
  return rows[0] ?? null;
}

export async function deleteWithdrawAllowlist(
  db: pg.Pool,
  id: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM withdraw_route_allowlist WHERE id = $1`,
    [id],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Ensure CAD route allowlist has this dest address (idempotent).
 * Used when address is already verified as live deposit on dest exchange.
 */
export async function ensureWithdrawAllowlist(
  db: pg.Pool,
  params: {
    source: ExchangeId;
    dest: ExchangeId;
    asset: string;
    network: string;
    destAddress: string;
    destTag?: string | null;
    note?: string | null;
  },
): Promise<{ created: boolean; row: WithdrawAllowlistRow }> {
  if (!isPlausibleDepositAddress(params.destAddress)) {
    throw new Error(
      `withdraw allowlist: implausible dest address (${params.asset}/${params.network})`,
    );
  }
  const existing = await findWithdrawAllowlist(db, params);
  if (existing) {
    const wantTag =
      params.destTag != null && String(params.destTag).trim() !== ""
        ? String(params.destTag).trim()
        : null;
    if (wantTag && !existing.dest_tag) {
      const row = await upsertWithdrawAllowlist(db, {
        ...params,
        destTag: wantTag,
        note: existing.note,
      });
      return { created: false, row };
    }
    return { created: false, row: existing };
  }
  const row = await upsertWithdrawAllowlist(db, params);
  return { created: true, row };
}

/**
 * True when CEX API withdraw already succeeded on this route (or seeded from one).
 * "auto from live deposit preview" alone is NOT proven — that only knows the
 * dest deposit address, not that source CEX will accept API withdrawal.
 */
export async function loadProvenWithdrawRouteKeys(
  db: pg.Pool,
): Promise<Set<string>> {
  const keys = new Set<string>();
  const add = (
    asset: string,
    source: string,
    dest: string,
    network: string,
  ) => {
    const a = asset.toUpperCase();
    const n = network.toLowerCase();
    if (!a || !n || !source || !dest) return;
    keys.add(`${a}|${source.toLowerCase()}|${dest.toLowerCase()}|${n}`);
  };

  const { rows: al } = await db.query<{
    source_exchange: string;
    dest_exchange: string;
    asset: string;
    network: string;
  }>(
    `SELECT source_exchange, dest_exchange, asset, network
     FROM withdraw_route_allowlist
     WHERE note ILIKE '%learned from%'
        OR note ILIKE '%seeded from completed%'
        OR note ILIKE '%operator confirmed%'`,
  );
  for (const r of al) {
    add(r.asset, r.source_exchange, r.dest_exchange, r.network);
  }

  const { rows: tr } = await db.query<{
    buy_exchange: string;
    sell_exchange: string;
    symbol: string;
    withdraw_network: string | null;
    network: string | null;
  }>(
    `SELECT buy_exchange, sell_exchange, symbol, withdraw_network, network
     FROM executed_trades
     WHERE mode = 'live'
       AND status = 'completed'
       AND asset_withdraw_id IS NOT NULL`,
  );
  for (const r of tr) {
    const asset = r.symbol.split("/")[0]?.toUpperCase() ?? "";
    const net = r.withdraw_network ?? r.network ?? "";
    add(asset, r.buy_exchange, r.sell_exchange, net);
  }
  return keys;
}

export function provenRouteKey(
  asset: string,
  source: string,
  dest: string,
  network: string | null | undefined,
): string | null {
  if (!network) return null;
  return `${asset.toUpperCase()}|${source.toLowerCase()}|${dest.toLowerCase()}|${network.toLowerCase()}`;
}

/** Seed from completed live rounds that already withdrew successfully. */
export async function seedWithdrawAllowlistFromCompleted(
  db: pg.Pool,
): Promise<number> {
  const { rows } = await db.query<{
    buy_exchange: ExchangeId;
    sell_exchange: ExchangeId;
    symbol: string;
    withdraw_network: string | null;
    network: string | null;
    withdraw_address: string | null;
    legs_json: {
      deposit_target?: { address?: string; network?: string };
      asset_withdraw?: { address?: string; network?: string; asset?: string };
    } | null;
  }>(
    `SELECT buy_exchange, sell_exchange, symbol, withdraw_network, network,
            withdraw_address, legs_json
     FROM executed_trades
     WHERE mode = 'live'
       AND status = 'completed'
       AND asset_withdraw_id IS NOT NULL`,
  );
  let n = 0;
  for (const r of rows) {
    const asset =
      r.legs_json?.asset_withdraw?.asset ??
      r.symbol.split("/")[0]?.toUpperCase() ??
      "";
    const network =
      r.withdraw_network ??
      r.network ??
      r.legs_json?.deposit_target?.network ??
      r.legs_json?.asset_withdraw?.network ??
      "";
    const address =
      r.withdraw_address ??
      r.legs_json?.deposit_target?.address ??
      r.legs_json?.asset_withdraw?.address ??
      "";
    if (!asset || !network || !address) continue;
    await upsertWithdrawAllowlist(db, {
      source: r.buy_exchange,
      dest: r.sell_exchange,
      asset,
      network,
      destAddress: address,
      note: "seeded from completed live",
    });
    n += 1;
  }
  return n;
}
