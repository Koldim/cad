-- Ops hardening stage 2: Go/No-Go readiness + smoke notional cap

INSERT INTO app_settings (key, value_json)
VALUES
  ('smoke_max_notional_usdt', '50'::jsonb),
  (
    'live_readiness_json',
    '{
      "version": 1,
      "go": false,
      "checks": {},
      "go_set_at": null,
      "go_set_by": null,
      "revoked_at": null,
      "revoke_reason": null
    }'::jsonb
  )
ON CONFLICT (key) DO NOTHING;
