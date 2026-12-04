-- Guided Round stage 5: kill-switch + daily cap helpers

INSERT INTO app_settings (key, value_json)
VALUES
  ('guided_kill_switch', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Link guided executed_trades → round_trips (idempotent upsert key)
ALTER TABLE round_trips
  ADD COLUMN IF NOT EXISTS guided_trade_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS round_trips_guided_trade_id_uidx
  ON round_trips (guided_trade_id);
