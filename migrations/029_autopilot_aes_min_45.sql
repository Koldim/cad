-- Learning AES floor 48 → 45 (E3: skip_log showed live net ≥0.35% with score 41–47).
UPDATE app_settings
SET value_json = '45'::jsonb, updated_at = now()
WHERE key = 'autopilot_aes_min_score';

INSERT INTO app_settings (key, value_json)
VALUES ('autopilot_aes_min_score', '45'::jsonb)
ON CONFLICT (key) DO NOTHING;
