-- Guided Round stage 4: address book + asset withdraw/deposit timeouts

CREATE TABLE IF NOT EXISTS address_book (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange     TEXT NOT NULL,
  asset        TEXT NOT NULL,
  network      TEXT NOT NULL,
  address      TEXT NOT NULL,
  tag          TEXT,
  label        TEXT,
  verified_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (exchange, asset, network, address)
);

CREATE INDEX IF NOT EXISTS address_book_lookup_idx
  ON address_book (exchange, asset, network);

ALTER TABLE executed_trades
  ADD COLUMN IF NOT EXISTS client_asset_withdraw_id TEXT,
  ADD COLUMN IF NOT EXISTS asset_withdraw_id TEXT,
  ADD COLUMN IF NOT EXISTS withdraw_address TEXT,
  ADD COLUMN IF NOT EXISTS withdraw_network TEXT;

INSERT INTO app_settings (key, value_json)
VALUES
  ('asset_deposit_timeout_ms', '2700000'::jsonb),
  ('asset_deposit_poll_ms', '10000'::jsonb)
ON CONFLICT (key) DO NOTHING;
