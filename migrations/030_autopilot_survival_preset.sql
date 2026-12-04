-- Offline episode study 2026-10-24: Learning entry floors for rail survival.
-- sticky 20 + min_net 0.35 → ~6% survive ~3m rail; sticky 90 + peak~1.0 → ~19–22%.
-- Trade fewer arms for higher chance edge outlives withdraw+deposit.

UPDATE app_settings
SET value_json = '0.80'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_net_pct';

UPDATE app_settings
SET value_json = '90000'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_episode_age_ms';

UPDATE app_settings
SET value_json = '50'::jsonb, updated_at = now()
WHERE key = 'autopilot_aes_min_score';

INSERT INTO app_settings (key, value_json)
VALUES
  ('autopilot_min_net_pct', '0.80'::jsonb),
  ('autopilot_min_episode_age_ms', '90000'::jsonb),
  ('autopilot_aes_min_score', '50'::jsonb)
ON CONFLICT (key) DO UPDATE
  SET value_json = EXCLUDED.value_json,
      updated_at = now();
