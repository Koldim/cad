-- Add BloFin as 10th live venue (keep bitget+kucoin+bitunix+coinw+phemex+xt in DB CHECKs for legacy).
-- Do not require ourbit.
ALTER TABLE exchange_credentials
  DROP CONSTRAINT IF EXISTS exchange_credentials_exchange_check;
ALTER TABLE exchange_credentials
  ADD CONSTRAINT exchange_credentials_exchange_check
  CHECK (exchange IN ('bybit', 'gate', 'bingx', 'bitget', 'okx', 'kucoin', 'bitunix', 'coinw', 'phemex', 'xt', 'blofin'));

ALTER TABLE exchange_fills
  DROP CONSTRAINT IF EXISTS exchange_fills_exchange_check;
ALTER TABLE exchange_fills
  ADD CONSTRAINT exchange_fills_exchange_check
  CHECK (exchange IN ('bybit', 'gate', 'bingx', 'bitget', 'okx', 'kucoin', 'bitunix', 'coinw', 'phemex', 'xt', 'blofin'));

ALTER TABLE exchange_withdrawals
  DROP CONSTRAINT IF EXISTS exchange_withdrawals_exchange_check;
ALTER TABLE exchange_withdrawals
  ADD CONSTRAINT exchange_withdrawals_exchange_check
  CHECK (exchange IN ('bybit', 'gate', 'bingx', 'bitget', 'okx', 'kucoin', 'bitunix', 'coinw', 'phemex', 'xt', 'blofin'));

ALTER TABLE exchange_deposits
  DROP CONSTRAINT IF EXISTS exchange_deposits_exchange_check;
ALTER TABLE exchange_deposits
  ADD CONSTRAINT exchange_deposits_exchange_check
  CHECK (exchange IN ('bybit', 'gate', 'bingx', 'bitget', 'okx', 'kucoin', 'bitunix', 'coinw', 'phemex', 'xt', 'blofin'));

ALTER TABLE outcome_poll_state
  DROP CONSTRAINT IF EXISTS outcome_poll_state_exchange_check;
ALTER TABLE outcome_poll_state
  ADD CONSTRAINT outcome_poll_state_exchange_check
  CHECK (exchange IN ('bybit', 'gate', 'bingx', 'bitget', 'okx', 'kucoin', 'bitunix', 'coinw', 'phemex', 'xt', 'blofin'));

ALTER TABLE round_trips
  DROP CONSTRAINT IF EXISTS round_trips_buy_exchange_check;
ALTER TABLE round_trips
  ADD CONSTRAINT round_trips_buy_exchange_check
  CHECK (buy_exchange IN ('bybit', 'gate', 'bingx', 'bitget', 'okx', 'kucoin', 'bitunix', 'coinw', 'phemex', 'xt', 'blofin'));

ALTER TABLE round_trips
  DROP CONSTRAINT IF EXISTS round_trips_sell_exchange_check;
ALTER TABLE round_trips
  ADD CONSTRAINT round_trips_sell_exchange_check
  CHECK (sell_exchange IN ('bybit', 'gate', 'bingx', 'bitget', 'okx', 'kucoin', 'bitunix', 'coinw', 'phemex', 'xt', 'blofin'));

ALTER TABLE withdraw_route_allowlist
  DROP CONSTRAINT IF EXISTS withdraw_route_allowlist_source_check;
ALTER TABLE withdraw_route_allowlist
  ADD CONSTRAINT withdraw_route_allowlist_source_check
  CHECK (source_exchange = ANY (ARRAY['bybit','gate','bingx','bitget','okx','kucoin','bitunix','coinw','phemex','xt','blofin']));

ALTER TABLE withdraw_route_allowlist
  DROP CONSTRAINT IF EXISTS withdraw_route_allowlist_dest_check;
ALTER TABLE withdraw_route_allowlist
  ADD CONSTRAINT withdraw_route_allowlist_dest_check
  CHECK (dest_exchange = ANY (ARRAY['bybit','gate','bingx','bitget','okx','kucoin','bitunix','coinw','phemex','xt','blofin']));
