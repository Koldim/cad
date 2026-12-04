-- Signal analytics: observational episodes above threshold (stages 0–2)

CREATE TABLE IF NOT EXISTS signal_episodes (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  spread_id           TEXT NOT NULL,
  symbol              TEXT NOT NULL,
  asset               TEXT NOT NULL,
  buy_exchange        TEXT NOT NULL,
  sell_exchange       TEXT NOT NULL,
  network             TEXT,
  network_label       TEXT,
  threshold_pct       NUMERIC NOT NULL,
  started_at          TIMESTAMPTZ NOT NULL,
  ended_at            TIMESTAMPTZ,
  duration_ms         BIGINT NOT NULL DEFAULT 0,
  peak_net_pct        NUMERIC NOT NULL,
  median_net_pct      NUMERIC,
  final_net_pct       NUMERIC,
  executable          BOOLEAN NOT NULL DEFAULT false,
  route_ok            BOOLEAN NOT NULL DEFAULT false,
  fee_known           BOOLEAN NOT NULL DEFAULT false,
  withdraw_fee_usdt   NUMERIC,
  depth_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
  end_reason          TEXT
                        CHECK (
                          end_reason IS NULL
                          OR end_reason IN (
                            'below_threshold',
                            'wallet_closed',
                            'no_route',
                            'left_feed',
                            'shutdown',
                            'threshold_changed'
                          )
                        ),
  run_id              UUID NOT NULL,
  run_meta_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  net_samples_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS signal_episodes_started_idx
  ON signal_episodes (started_at DESC);
CREATE INDEX IF NOT EXISTS signal_episodes_ended_idx
  ON signal_episodes (ended_at DESC NULLS FIRST);
CREATE INDEX IF NOT EXISTS signal_episodes_asset_idx
  ON signal_episodes (asset, started_at DESC);
CREATE INDEX IF NOT EXISTS signal_episodes_pair_idx
  ON signal_episodes (buy_exchange, sell_exchange, started_at DESC);
CREATE INDEX IF NOT EXISTS signal_episodes_open_idx
  ON signal_episodes (spread_id)
  WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS signal_episodes_run_idx
  ON signal_episodes (run_id);

INSERT INTO app_settings (key, value_json)
VALUES
  ('analytics_min_net_pct', '0.6'::jsonb),
  ('analytics_notional_usdt', '5000'::jsonb)
ON CONFLICT (key) DO NOTHING;
