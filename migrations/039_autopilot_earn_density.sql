-- Earn density preset (income focus): sticky45 + min_net 1.0% + rail≤60s.
-- Replaces sticky90 / 1.2% which offline-modeled ~2%/mo vs ~10–12%/mo here.
-- AES 50 and transfer_p50 60s unchanged.

UPDATE app_settings
SET value_json = '1.0'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_net_pct';

UPDATE app_settings
SET value_json = '45000'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_episode_age_ms';

UPDATE app_settings
SET value_json = '60000'::jsonb, updated_at = now()
WHERE key = 'autopilot_max_transfer_p50_ms';

UPDATE app_settings
SET value_json = '50'::jsonb, updated_at = now()
WHERE key = 'autopilot_aes_min_score';

INSERT INTO app_settings (key, value_json)
VALUES
  ('autopilot_min_net_pct', '1.0'::jsonb),
  ('autopilot_min_episode_age_ms', '45000'::jsonb),
  ('autopilot_max_transfer_p50_ms', '60000'::jsonb),
  ('autopilot_aes_min_score', '50'::jsonb)
ON CONFLICT (key) DO NOTHING;
