-- Stage 3: read-only exchange outcome legs (+ stage 4/5 round_trips shell)

CREATE TABLE IF NOT EXISTS exchange_fills (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange            TEXT NOT NULL
                        CHECK (exchange IN ('bybit', 'gate', 'bingx')),
  exchange_trade_id   TEXT NOT NULL,
  order_id            TEXT,
  symbol              TEXT NOT NULL,
  asset               TEXT NOT NULL,
  side                TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  price               NUMERIC NOT NULL,
  qty                 NUMERIC NOT NULL,
  quote_qty           NUMERIC NOT NULL,
  fee                 NUMERIC NOT NULL DEFAULT 0,
  fee_asset           TEXT,
  is_maker            BOOLEAN,
  executed_at         TIMESTAMPTZ NOT NULL,
  raw_json            JSONB NOT NULL DEFAULT '{}'::jsonb,
  ingested_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (exchange, exchange_trade_id)
);

CREATE INDEX IF NOT EXISTS exchange_fills_executed_idx
  ON exchange_fills (executed_at DESC);
CREATE INDEX IF NOT EXISTS exchange_fills_asset_idx
  ON exchange_fills (asset, executed_at DESC);
CREATE INDEX IF NOT EXISTS exchange_fills_ex_side_idx
  ON exchange_fills (exchange, side, executed_at DESC);
CREATE INDEX IF NOT EXISTS exchange_fills_symbol_idx
  ON exchange_fills (symbol, executed_at DESC);

CREATE TABLE IF NOT EXISTS exchange_withdrawals (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange                TEXT NOT NULL
                            CHECK (exchange IN ('bybit', 'gate', 'bingx')),
  exchange_withdraw_id    TEXT NOT NULL,
  asset                   TEXT NOT NULL,
  amount                  NUMERIC NOT NULL,
  fee                     NUMERIC,
  fee_asset               TEXT,
  chain                   TEXT,
  txid                    TEXT,
  to_address              TEXT,
  status                  TEXT NOT NULL DEFAULT 'unknown'
                            CHECK (
                              status IN (
                                'pending',
                                'confirming',
                                'success',
                                'failed',
                                'cancelled',
                                'unknown'
                              )
                            ),
  created_at              TIMESTAMPTZ NOT NULL,
  updated_at              TIMESTAMPTZ,
  raw_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
  ingested_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (exchange, exchange_withdraw_id)
);

CREATE INDEX IF NOT EXISTS exchange_withdrawals_created_idx
  ON exchange_withdrawals (created_at DESC);
CREATE INDEX IF NOT EXISTS exchange_withdrawals_asset_idx
  ON exchange_withdrawals (asset, created_at DESC);
CREATE INDEX IF NOT EXISTS exchange_withdrawals_txid_idx
  ON exchange_withdrawals (txid)
  WHERE txid IS NOT NULL AND txid <> '';

CREATE TABLE IF NOT EXISTS exchange_deposits (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange                TEXT NOT NULL
                            CHECK (exchange IN ('bybit', 'gate', 'bingx')),
  exchange_deposit_id     TEXT NOT NULL,
  asset                   TEXT NOT NULL,
  amount                  NUMERIC NOT NULL,
  fee                     NUMERIC,
  fee_asset               TEXT,
  chain                   TEXT,
  txid                    TEXT,
  to_address              TEXT,
  status                  TEXT NOT NULL DEFAULT 'unknown'
                            CHECK (
                              status IN (
                                'pending',
                                'confirming',
                                'success',
                                'failed',
                                'cancelled',
                                'unknown'
                              )
                            ),
  created_at              TIMESTAMPTZ NOT NULL,
  updated_at              TIMESTAMPTZ,
  raw_json                JSONB NOT NULL DEFAULT '{}'::jsonb,
  ingested_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (exchange, exchange_deposit_id)
);

CREATE INDEX IF NOT EXISTS exchange_deposits_created_idx
  ON exchange_deposits (created_at DESC);
CREATE INDEX IF NOT EXISTS exchange_deposits_asset_idx
  ON exchange_deposits (asset, created_at DESC);
CREATE INDEX IF NOT EXISTS exchange_deposits_txid_idx
  ON exchange_deposits (txid)
  WHERE txid IS NOT NULL AND txid <> '';

CREATE TABLE IF NOT EXISTS outcome_poll_state (
  exchange            TEXT NOT NULL
                        CHECK (exchange IN ('bybit', 'gate', 'bingx')),
  kind                TEXT NOT NULL
                        CHECK (kind IN ('fills', 'withdrawals', 'deposits')),
  cursor_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_success_at     TIMESTAMPTZ,
  last_error          TEXT,
  rows_seen           BIGINT NOT NULL DEFAULT 0,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (exchange, kind)
);

-- Stage 4/5 shell: matcher writes here; stage 3 leaves empty.
CREATE TABLE IF NOT EXISTS round_trips (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status              TEXT NOT NULL
                        CHECK (
                          status IN (
                            'completed',
                            'in_transit',
                            'partial',
                            'abandoned',
                            'unmatched'
                          )
                        ),
  confidence          TEXT NOT NULL
                        CHECK (confidence IN ('high', 'medium', 'low')),
  asset               TEXT NOT NULL,
  buy_exchange        TEXT NOT NULL
                        CHECK (buy_exchange IN ('bybit', 'gate', 'bingx')),
  sell_exchange       TEXT NOT NULL
                        CHECK (sell_exchange IN ('bybit', 'gate', 'bingx')),
  network             TEXT,
  buy_fill_ids        UUID[] NOT NULL DEFAULT '{}',
  sell_fill_ids       UUID[] NOT NULL DEFAULT '{}',
  withdraw_id         UUID REFERENCES exchange_withdrawals(id) ON DELETE SET NULL,
  deposit_id          UUID REFERENCES exchange_deposits(id) ON DELETE SET NULL,
  episode_id          UUID REFERENCES signal_episodes(id) ON DELETE SET NULL,
  usdt_spent          NUMERIC,
  usdt_received       NUMERIC,
  fees_usdt           NUMERIC,
  pnl_usdt            NUMERIC,
  fact_net_pct        NUMERIC,
  started_at          TIMESTAMPTZ NOT NULL,
  completed_at        TIMESTAMPTZ,
  transit_ms          BIGINT,
  operator_tag        TEXT
                        CHECK (
                          operator_tag IS NULL
                          OR operator_tag IN ('not_ours', 'partial', 'reject_match')
                        ),
  match_meta_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS round_trips_started_idx
  ON round_trips (started_at DESC);
CREATE INDEX IF NOT EXISTS round_trips_status_idx
  ON round_trips (status, started_at DESC);
CREATE INDEX IF NOT EXISTS round_trips_asset_idx
  ON round_trips (asset, started_at DESC);
CREATE INDEX IF NOT EXISTS round_trips_episode_idx
  ON round_trips (episode_id)
  WHERE episode_id IS NOT NULL;
