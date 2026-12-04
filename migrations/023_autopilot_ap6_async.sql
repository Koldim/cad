-- AP6: allow multiple concurrent guided rounds per user (budget reservation in app).
-- Replace global one-active with one-active-per-route (symbol+buy+sell).

DROP INDEX IF EXISTS executed_trades_one_active_per_user;

CREATE UNIQUE INDEX IF NOT EXISTS executed_trades_one_active_per_route
  ON executed_trades (user_id, symbol, buy_exchange, sell_exchange)
  WHERE status = 'in_progress' AND kind = 'guided';
