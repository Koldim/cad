-- Guided Round (human-gated): extend executed_trades + runtime flags

ALTER TABLE executed_trades
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'manual'
    CHECK (kind IN ('manual', 'guided')),
  ADD COLUMN IF NOT EXISTS guided_state TEXT,
  ADD COLUMN IF NOT EXISTS mode TEXT
    CHECK (mode IS NULL OR mode IN ('paper', 'live')),
  ADD COLUMN IF NOT EXISTS network TEXT,
  ADD COLUMN IF NOT EXISTS network_label TEXT,
  ADD COLUMN IF NOT EXISTS expected_net_usdt NUMERIC,
  ADD COLUMN IF NOT EXISTS expected_net_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS rebalance_plan_json JSONB,
  ADD COLUMN IF NOT EXISTS step_index INTEGER,
  ADD COLUMN IF NOT EXISTS step_label TEXT;

CREATE INDEX IF NOT EXISTS executed_trades_guided_active_idx
  ON executed_trades (kind, status)
  WHERE status = 'in_progress' AND kind = 'guided';

INSERT INTO app_settings (key, value_json)
VALUES
  ('guided_round_enabled', 'true'::jsonb),
  ('guided_round_paper', 'true'::jsonb),
  ('guided_round_spot_execute', 'false'::jsonb),
  ('guided_round_withdraw_execute', 'false'::jsonb),
  ('guided_round_rebalance_execute', 'false'::jsonb),
  ('max_notional_usdt', '200'::jsonb),
  ('max_daily_notional_usdt', '1000'::jsonb),
  ('warn_notional_usdt', '100'::jsonb),
  ('max_slippage_pct', '0.3'::jsonb),
  ('max_unwind_loss_usdt', '2'::jsonb),
  ('rebalance_max_fee_usdt', '3'::jsonb),
  ('rebalance_network_whitelist', '["arbitrum","base","tron"]'::jsonb),
  ('only_clear_spreads', 'true'::jsonb),
  ('paper_step_delay_ms', '2500'::jsonb)
ON CONFLICT (key) DO NOTHING;
