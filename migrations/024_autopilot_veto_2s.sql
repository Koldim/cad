-- Faster armed take window: 5s → 2s (operator: spread checks already gate AES).
UPDATE app_settings
SET value_json = '2000'::jsonb, updated_at = now()
WHERE key = 'autopilot_veto_ms';

INSERT INTO app_settings (key, value_json)
VALUES ('autopilot_veto_ms', '2000'::jsonb)
ON CONFLICT (key) DO NOTHING;
