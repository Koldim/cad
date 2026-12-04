-- Ops default for Learning: log feed spikes, do not revoke Go on every migrate.
UPDATE app_settings
SET value_json = '"log_only"'::jsonb, updated_at = now()
WHERE key = 'circuit_action';

UPDATE app_settings
SET value_json = '8'::jsonb, updated_at = now()
WHERE key = 'circuit_feed_incidents_n';

INSERT INTO app_settings (key, value_json)
VALUES
  ('circuit_action', '"log_only"'::jsonb),
  ('circuit_feed_incidents_n', '8'::jsonb)
ON CONFLICT (key) DO NOTHING;
