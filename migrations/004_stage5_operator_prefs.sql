-- Stage 5: per-user mute / pin prefs for bubble board filters

CREATE TABLE IF NOT EXISTS operator_prefs (
  user_id     UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  muted_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
  pinned_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  quiet_mode  BOOLEAN NOT NULL DEFAULT false,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO app_settings (key, value_json)
VALUES (
  'trade_checklist',
  '["Сверить free-баланс на бирже покупки в UI","Купить актив на бирже покупки (кнопка «Купить»)","Проверить сеть вывода (статус с биржи / админ)","Вывести актив на биржу продажи вручную","Дождаться депозита на бирже продажи","Продать актив (кнопка «Продать»)","Зафиксировать результат в UI (этап 6)"]'::jsonb
)
ON CONFLICT (key) DO NOTHING;
