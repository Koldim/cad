-- Stage 3: credentials, sessions, audit_log

CREATE TABLE IF NOT EXISTS exchange_credentials (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange            TEXT NOT NULL CHECK (exchange IN ('bybit', 'gate', 'bingx')),
  label               TEXT NOT NULL DEFAULT 'default',
  api_key_enc         TEXT NOT NULL,
  api_secret_enc      TEXT NOT NULL,
  passphrase_enc      TEXT,
  permissions_json    JSONB NOT NULL DEFAULT '{"spot":true,"balance":true,"withdraw":false}'::jsonb,
  withdrawal_enabled  BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  rotated_at          TIMESTAMPTZ,
  UNIQUE (exchange, label)
);

CREATE TABLE IF NOT EXISTS sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash    TEXT NOT NULL UNIQUE,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip            TEXT,
  user_agent    TEXT
);

CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID REFERENCES users(id),
  action      TEXT NOT NULL,
  meta_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_created_at_idx ON audit_log(created_at DESC);

INSERT INTO app_settings (key, value_json)
VALUES
  ('min_net_pct', '-0.2'::jsonb),
  ('push_interval_ms', '400'::jsonb),
  ('parser_stale_ms', '15000'::jsonb),
  ('balance_poll_ms', '15000'::jsonb)
ON CONFLICT (key) DO NOTHING;
