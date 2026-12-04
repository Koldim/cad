-- Stage 5: cooldown, fee buffer, circuit breaker thresholds

-- Defaults only — never overwrite operator-tuned circuit/equalize on re-migrate.
INSERT INTO app_settings (key, value_json)
VALUES
  ('round_cooldown_s', '30'::jsonb),
  ('inventory_fee_buffer_usdt', '2'::jsonb),
  ('circuit_feed_incidents_n', '3'::jsonb),
  ('circuit_feed_window_s', '900'::jsonb),
  ('circuit_needs_attention_n', '3'::jsonb),
  ('circuit_needs_attention_window_s', '3600'::jsonb),
  ('circuit_action', '"revoke_go"'::jsonb),
  -- equalize stays shadow-safe until operator S6
  ('equalize_shadow_only', 'true'::jsonb),
  ('guided_round_equalize_execute', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS exchange_health_events (
  id            BIGSERIAL PRIMARY KEY,
  exchange      TEXT NOT NULL,
  from_health   TEXT,
  to_health     TEXT NOT NULL,
  ping_ms       INT,
  detail        TEXT,
  taken_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS exchange_health_events_taken_idx
  ON exchange_health_events (taken_at DESC);

CREATE INDEX IF NOT EXISTS exchange_health_events_ex_taken_idx
  ON exchange_health_events (exchange, taken_at DESC);
