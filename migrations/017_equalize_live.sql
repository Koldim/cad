-- Stage 4: live equalize timing + optional confirm + episode quality

INSERT INTO app_settings (key, value_json)
VALUES
  ('equalize_require_confirm', 'false'::jsonb),
  ('equalize_deposit_timeout_ms', '2700000'::jsonb),
  ('equalize_poll_ms', '8000'::jsonb)
ON CONFLICT (key) DO NOTHING;

ALTER TABLE signal_episodes
  ADD COLUMN IF NOT EXISTS quality TEXT NOT NULL DEFAULT 'clean';

ALTER TABLE signal_episodes
  DROP CONSTRAINT IF EXISTS signal_episodes_quality_check;

ALTER TABLE signal_episodes
  ADD CONSTRAINT signal_episodes_quality_check
  CHECK (quality IN ('clean', 'quarantine'));

UPDATE signal_episodes
SET quality = 'quarantine'
WHERE end_reason = 'implausible_net'
  AND quality <> 'quarantine';

CREATE INDEX IF NOT EXISTS signal_episodes_quality_idx
  ON signal_episodes (quality, started_at DESC);
