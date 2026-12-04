-- Earn preset (offline 2026-10-24): ~75–80% edge survival when rail≲60s.
-- peak≥1.2 + soft-ban short-lived assets + transfer_p50 gate ≤60s.
-- sticky stays 90s (banBot_p12_s90_r60 ≈ 75.7% on episodes).

UPDATE app_settings
SET value_json = '1.2'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_net_pct';

UPDATE app_settings
SET value_json = '90000'::jsonb, updated_at = now()
WHERE key = 'autopilot_min_episode_age_ms';

INSERT INTO app_settings (key, value_json)
VALUES
  ('autopilot_min_net_pct', '1.2'::jsonb),
  ('autopilot_min_episode_age_ms', '90000'::jsonb),
  ('autopilot_max_transfer_p50_ms', '60000'::jsonb),
  (
    'autopilot_asset_soft_ban',
    '["NEAR","WLD","FET","OP","XRP","INJ","WIF","FLOKI","TIA","HBAR","SEI","SAND"]'::jsonb
  )
ON CONFLICT (key) DO UPDATE
  SET value_json = EXCLUDED.value_json,
      updated_at = now();
