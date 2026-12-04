-- Source→dest withdraw allowlist: CAD must not buy until operator confirms
-- the sell deposit address is whitelisted/verified on the buy (source) CEX.

CREATE TABLE IF NOT EXISTS withdraw_route_allowlist (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_exchange  TEXT NOT NULL,
  dest_exchange    TEXT NOT NULL,
  asset            TEXT NOT NULL,
  network          TEXT NOT NULL,
  dest_address     TEXT NOT NULL,
  note             TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_exchange, dest_exchange, asset, network, dest_address),
  CONSTRAINT withdraw_route_allowlist_source_check
    CHECK (source_exchange = ANY (ARRAY['bybit','gate','bingx','bitget','okx'])),
  CONSTRAINT withdraw_route_allowlist_dest_check
    CHECK (dest_exchange = ANY (ARRAY['bybit','gate','bingx','bitget','okx']))
);

CREATE INDEX IF NOT EXISTS withdraw_route_allowlist_lookup_idx
  ON withdraw_route_allowlist (source_exchange, dest_exchange, asset, network);
