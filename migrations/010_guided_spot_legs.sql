-- Guided Round stage 2: spot fill / idempotency fields

ALTER TABLE executed_trades
  ADD COLUMN IF NOT EXISTS legs_json JSONB,
  ADD COLUMN IF NOT EXISTS client_buy_order_id TEXT,
  ADD COLUMN IF NOT EXISTS buy_order_id TEXT,
  ADD COLUMN IF NOT EXISTS buy_fill_qty NUMERIC,
  ADD COLUMN IF NOT EXISTS buy_fill_price NUMERIC,
  ADD COLUMN IF NOT EXISTS buy_fee_usdt NUMERIC,
  ADD COLUMN IF NOT EXISTS client_sell_order_id TEXT,
  ADD COLUMN IF NOT EXISTS sell_order_id TEXT,
  ADD COLUMN IF NOT EXISTS sell_fill_qty NUMERIC,
  ADD COLUMN IF NOT EXISTS sell_fill_price NUMERIC,
  ADD COLUMN IF NOT EXISTS sell_fee_usdt NUMERIC,
  ADD COLUMN IF NOT EXISTS mid_at_confirm NUMERIC,
  ADD COLUMN IF NOT EXISTS failure_reason TEXT,
  ADD COLUMN IF NOT EXISTS unwind_confirm_required BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS executed_trades_client_buy_order_id_uidx
  ON executed_trades (client_buy_order_id)
  WHERE client_buy_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS executed_trades_client_sell_order_id_uidx
  ON executed_trades (client_sell_order_id)
  WHERE client_sell_order_id IS NOT NULL;
