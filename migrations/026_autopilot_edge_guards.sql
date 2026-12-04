-- Tighter Learning edges + require proven CEX withdraw before auto-start.
UPDATE app_settings
SET value_json = '0.35'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_net_pct';

UPDATE app_settings
SET value_json = '55'::jsonb, updated_at = now()
WHERE key = 'autopilot_aes_min_score';

INSERT INTO app_settings (key, value_json)
VALUES
  ('autopilot_min_net_pct', '0.35'::jsonb),
  ('autopilot_aes_min_score', '55'::jsonb),
  ('autopilot_require_proven_withdraw', 'true'::jsonb)
ON CONFLICT (key) DO UPDATE
  SET value_json = EXCLUDED.value_json,
      updated_at = now()
  WHERE app_settings.key = 'autopilot_require_proven_withdraw';
