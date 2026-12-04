-- Stage 0: minimal schema (users + app_settings)
-- Remaining tables land in later stages.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  role          TEXT NOT NULL CHECK (role IN ('operator', 'admin')),
  password_hash TEXT NOT NULL,
  locale        TEXT NOT NULL DEFAULT 'ru' CHECK (locale IN ('ru', 'vi', 'en')),
  timezone      TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_settings (
  key         TEXT PRIMARY KEY,
  value_json  JSONB NOT NULL,
  updated_by  UUID REFERENCES users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO app_settings (key, value_json)
VALUES
  ('reference_notional_mode', '"fixed"'::jsonb),
  ('reference_notional_usdt', '500'::jsonb)
ON CONFLICT (key) DO NOTHING;
