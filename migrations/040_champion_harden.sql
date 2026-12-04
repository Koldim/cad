-- CHAMPION_HARDEN: Dual Careful/Risky + V0-BG + size ladder + harden knobs.
-- Default size stage S0 (fixed ~400) — raise to S2/S3 only after Armed smoke.
-- Does NOT flip autopilot_mode to armed.

INSERT INTO app_settings (key, value_json)
VALUES
  ('autopilot_champion_enabled', 'true'::jsonb),
  ('autopilot_size_stage', '"S0"'::jsonb),
  ('autopilot_careful_floor_net_pct', '0.95'::jsonb),
  ('autopilot_risky_floor_net_pct', '0.75'::jsonb),
  ('autopilot_careful_sticky_ms', '40000'::jsonb),
  ('autopilot_risky_sticky_ms', '25000'::jsonb),
  ('autopilot_careful_fixed_usdt', '400'::jsonb),
  ('autopilot_risky_fixed_usdt', '120'::jsonb),
  ('autopilot_careful_lo_usdt', '100'::jsonb),
  ('autopilot_careful_hi_usdt', '2000'::jsonb),
  ('autopilot_risky_lo_usdt', '100'::jsonb),
  ('autopilot_risky_hi_usdt', '500'::jsonb),
  ('autopilot_risky_slot_frac', '0.30'::jsonb),
  ('autopilot_risky_local_halt_ms', '1800000'::jsonb),
  ('autopilot_reentry_cooldown_ms', '900000'::jsonb),
  ('autopilot_deploy_cap_usdt', '21000'::jsonb),
  ('autopilot_asset_lock', 'true'::jsonb),
  ('autopilot_exch_mutex', 'true'::jsonb),
  ('autopilot_bg_probe_sticky_ms', '45000'::jsonb),
  ('autopilot_bg_window_min', '60'::jsonb),
  ('autopilot_max_concurrent', '12'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Stage caps for S0 (fixed) — hi unused until S2+; keep S0 fixed keys authoritative.
UPDATE app_settings
SET value_json = '12'::jsonb, updated_at = now()
WHERE key = 'autopilot_max_concurrent'
  AND (value_json::text)::numeric < 12;
