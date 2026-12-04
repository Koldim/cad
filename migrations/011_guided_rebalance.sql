-- Guided Round stage 3: rebalance timeouts + whitelist fix (tron → trc20)

INSERT INTO app_settings (key, value_json)
VALUES
  ('rebalance_deposit_timeout_ms', '1800000'::jsonb),
  ('rebalance_poll_ms', '8000'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Fix legacy whitelist id if still "tron"
UPDATE app_settings
SET value_json = '["arbitrum","base","trc20"]'::jsonb
WHERE key = 'rebalance_network_whitelist'
  AND value_json::text LIKE '%tron%';
