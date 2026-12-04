-- Stage 7: regulatory banner + gas thresholds (optional settings)

INSERT INTO app_settings (key, value_json)
VALUES
  (
    'regulatory_banner',
    '"Только ручной мониторинг. Продукт не торгует и не выводит средства. Не финансовый совет."'::jsonb
  ),
  ('gas_high_blocks', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
