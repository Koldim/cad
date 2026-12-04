-- Analytics: allow closing episodes as implausible (poisoned / dead-feed nets)

ALTER TABLE signal_episodes
  DROP CONSTRAINT IF EXISTS signal_episodes_end_reason_check;

ALTER TABLE signal_episodes
  ADD CONSTRAINT signal_episodes_end_reason_check
  CHECK (
    end_reason IS NULL
    OR end_reason IN (
      'below_threshold',
      'wallet_closed',
      'no_route',
      'left_feed',
      'shutdown',
      'threshold_changed',
      'implausible_net'
    )
  );

INSERT INTO app_settings (key, value_json)
VALUES ('analytics_max_plausible_net_pct', '1.5'::jsonb)
ON CONFLICT (key) DO NOTHING;
