-- Stage 6: executed trades + P&L snapshots

CREATE TABLE IF NOT EXISTS executed_trades (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  spread_id            TEXT NOT NULL,
  symbol               TEXT NOT NULL,
  buy_exchange         TEXT NOT NULL,
  sell_exchange        TEXT NOT NULL,
  notional_usdt        NUMERIC NOT NULL,
  net_pct_at_take      NUMERIC,
  status               TEXT NOT NULL
                         CHECK (status IN ('in_progress', 'completed', 'abandoned', 'failed')),
  checklist_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  balance_before_usdt  NUMERIC,
  balance_after_usdt   NUMERIC,
  realized_pnl_usdt    NUMERIC,
  balance_warning      TEXT,
  started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at             TIMESTAMPTZ,
  notes                TEXT
);

CREATE INDEX IF NOT EXISTS executed_trades_user_started_idx
  ON executed_trades (user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS executed_trades_status_idx
  ON executed_trades (status);
CREATE UNIQUE INDEX IF NOT EXISTS executed_trades_one_active_per_user
  ON executed_trades (user_id)
  WHERE status = 'in_progress';

INSERT INTO app_settings (key, value_json)
VALUES
  ('bal_stale_blocks', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
