-- Retention defaults for analytics and balance history.
-- Does not delete data by itself. The prune job reads these keys.

INSERT INTO app_settings (key, value_json)
VALUES
  ('retention_episode_quarantine_days', '7'::jsonb),
  ('retention_episode_junk_days', '14'::jsonb),
  ('retention_episode_clean_days', '90'::jsonb),
  ('retention_balance_snapshot_days', '7'::jsonb),
  ('retention_balance_aggregate_days', '30'::jsonb),
  ('retention_health_events_days', '30'::jsonb)
ON CONFLICT (key) DO NOTHING;
