-- Learning accel:
-- veto 0 · exploration 0 · sticky episode 20s (Learning default in code too).
UPDATE app_settings
SET value_json = '0'::jsonb, updated_at = now()
WHERE key = 'autopilot_veto_ms';

UPDATE app_settings
SET value_json = '0'::jsonb, updated_at = now()
WHERE key = 'autopilot_exploration_pct';

UPDATE app_settings
SET value_json = '20000'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_episode_age_ms';

INSERT INTO app_settings (key, value_json)
VALUES
  ('autopilot_veto_ms', '0'::jsonb),
  ('autopilot_exploration_pct', '0'::jsonb),
  ('autopilot_min_episode_age_ms', '20000'::jsonb)
ON CONFLICT (key) DO NOTHING;
