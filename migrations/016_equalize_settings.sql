-- Ops hardening stage 3: equalize flags (live execute stays OFF; shadow default ON)

INSERT INTO app_settings (key, value_json)
VALUES
  ('guided_round_equalize_execute', 'false'::jsonb),
  ('equalize_shadow_only', 'true'::jsonb),
  ('equalize_min_delta_usdt', '10'::jsonb),
  ('equalize_min_leg_usdt', '5'::jsonb),
  ('equalize_max_fee_usdt', '3'::jsonb),
  ('equalize_max_fee_pct_of_leg', '1'::jsonb),
  ('inventory_skew_warn_pct', '12'::jsonb)
ON CONFLICT (key) DO NOTHING;
