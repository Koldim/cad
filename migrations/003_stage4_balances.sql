-- Stage 4: balance snapshots, aggregates, fx rates cache

CREATE TABLE IF NOT EXISTS balance_snapshots (
  id          BIGSERIAL PRIMARY KEY,
  exchange    TEXT NOT NULL,
  asset       TEXT NOT NULL,
  free        NUMERIC NOT NULL,
  locked      NUMERIC NOT NULL,
  total       NUMERIC NOT NULL,
  usdt_rate   NUMERIC NOT NULL,
  usdt_value  NUMERIC NOT NULL,
  rate_source TEXT NOT NULL DEFAULT 'mid',
  taken_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS balance_snapshots_taken_at_idx
  ON balance_snapshots (taken_at DESC);
CREATE INDEX IF NOT EXISTS balance_snapshots_ex_asset_idx
  ON balance_snapshots (exchange, asset, taken_at DESC);

CREATE TABLE IF NOT EXISTS balance_aggregates (
  id                 BIGSERIAL PRIMARY KEY,
  total_equity_usdt  NUMERIC NOT NULL,
  total_free_usdt    NUMERIC NOT NULL,
  breakdown_json     JSONB NOT NULL,
  taken_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_stale           BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS balance_aggregates_taken_at_idx
  ON balance_aggregates (taken_at DESC);

CREATE TABLE IF NOT EXISTS fx_rates_cache (
  asset       TEXT PRIMARY KEY,
  usdt_rate   NUMERIC NOT NULL,
  source      TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
