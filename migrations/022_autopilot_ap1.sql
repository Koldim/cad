-- Supervised Autopilot AP1/AP2: settings + shadow/missed log

CREATE TABLE IF NOT EXISTS autopilot_shadow_log (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind            TEXT NOT NULL
                    CHECK (kind IN ('shadow_arm', 'missed', 'advise_top')),
  mode            TEXT NOT NULL DEFAULT 'advise',
  spread_id       TEXT,
  symbol          TEXT NOT NULL,
  buy_exchange    TEXT NOT NULL,
  sell_exchange   TEXT NOT NULL,
  network         TEXT,
  all_in_net_pct  NUMERIC,
  all_in_net_usdt NUMERIC,
  amount_usdt     NUMERIC,
  aes_score       NUMERIC,
  armable         BOOLEAN NOT NULL DEFAULT false,
  reasons_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  meta_json       JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS autopilot_shadow_log_created_idx
  ON autopilot_shadow_log (created_at DESC);
CREATE INDEX IF NOT EXISTS autopilot_shadow_log_kind_idx
  ON autopilot_shadow_log (kind, created_at DESC);

INSERT INTO app_settings (key, value_json)
VALUES
  ('autopilot_mode', '"off"'::jsonb),
  ('autopilot_veto_ms', '5000'::jsonb),
  ('autopilot_idle_timeout_min', '60'::jsonb),
  ('autopilot_max_concurrent', '1'::jsonb),
  ('autopilot_aes_min_score', '70'::jsonb),
  ('autopilot_min_net_pct', '0'::jsonb),
  ('autopilot_lookback_short_ms', '43200000'::jsonb),
  ('autopilot_lookback_long_ms', '1209600000'::jsonb),
  ('autopilot_min_samples', '8'::jsonb),
  ('autopilot_tick_ms', '20000'::jsonb),
  ('autopilot_burn_halt_usdt', '5'::jsonb),
  ('autopilot_fee_buffer_usdt', '2'::jsonb),
  ('autopilot_cooldown_base_ms', '1800000'::jsonb),
  ('autopilot_exploration_pct', '10'::jsonb)
ON CONFLICT (key) DO NOTHING;
