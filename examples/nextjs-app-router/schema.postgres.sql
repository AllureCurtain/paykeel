-- Paykeel PostgreSQL Reference Schema
-- All monetary amounts are stored as integer minor units (BIGINT, e.g. cents / fen).
-- NEVER use FLOAT / DOUBLE for currency amounts.

CREATE TABLE IF NOT EXISTS orders (
  order_id          TEXT PRIMARY KEY,
  user_id           TEXT,
  provider          TEXT NOT NULL,
  provider_order_id TEXT,
  sku               TEXT NOT NULL,
  amount            BIGINT NOT NULL CHECK (amount > 0),
  currency          CHAR(3) NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'succeeded', 'failed', 'closed', 'refunded', 'partially_refunded')),
  refunded_amount   BIGINT NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  paid_at           TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_provider_order_id
  ON orders (provider, provider_order_id)
  WHERE provider_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_pending_created_at
  ON orders (created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_orders_user_created
  ON orders (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS webhook_events (
  provider     TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  order_id     TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, event_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_order_id
  ON webhook_events (order_id)
  WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ledger_entries (
  entry_id   TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL REFERENCES orders (order_id),
  user_id    TEXT,
  amount     BIGINT NOT NULL, -- positive for payment credit, negative for refund/chargeback debit
  currency   CHAR(3) NOT NULL,
  reason     TEXT NOT NULL,   -- e.g. 'payment.succeeded', 'refund.succeeded', 'dispute.created'
  event_id   TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, reason, event_id)
);

CREATE TABLE IF NOT EXISTS risk_events (
  provider    TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  order_id    TEXT,
  event_type  TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, event_id)
);

CREATE INDEX IF NOT EXISTS idx_risk_events_order_id
  ON risk_events (order_id)
  WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS subscriptions (
  provider             TEXT NOT NULL,
  subscription_id      TEXT NOT NULL,
  user_id              TEXT,
  customer_id          TEXT,
  product_id           TEXT,
  status               TEXT NOT NULL
                       CHECK (status IN ('active', 'trialing', 'past_due', 'paused', 'unpaid', 'canceled')),
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  current_period_start TIMESTAMPTZ,
  current_period_end   TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, subscription_id)
);

CREATE TABLE IF NOT EXISTS entitlements (
  user_id     TEXT PRIMARY KEY,
  expires_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id
  ON subscriptions (user_id);

-- =============================================================================
-- Atomic Webhook Deduplication & Ledger Posting Pattern (SINGLE TRANSACTION!)
-- =============================================================================
-- NEVER run `INSERT INTO webhook_events ... ON CONFLICT DO NOTHING` in a
-- separate transaction before updating `orders` and `ledger_entries`. If the
-- process crashes between the two writes, retries will be silently skipped and
-- the customer will be charged without receiving entitlements.
--
-- BEGIN;
--
--   -- 1. Atomically claim the event inside the transaction:
--   INSERT INTO webhook_events (provider, event_id, event_type, order_id)
--   VALUES ($1, $2, $3, $4)
--   ON CONFLICT (provider, event_id) DO NOTHING
--   RETURNING event_id;
--   -- If 0 rows returned -> duplicate delivery -> COMMIT & return HTTP 200 ACK.
--
--   -- 2. Transition order status (idempotent guard on `status = 'pending'`):
--   UPDATE orders
--   SET status = 'succeeded',
--       provider_order_id = COALESCE($5, provider_order_id),
--       paid_at = $6,
--       updated_at = NOW()
--   WHERE order_id = $4
--     AND status = 'pending';
--
--   -- 3. Post immutable ledger credit (same transaction):
--   INSERT INTO ledger_entries (entry_id, order_id, user_id, amount, currency, reason, event_id)
--   VALUES ($7, $4, $8, $9, $10, 'payment.succeeded', $2);
--
-- COMMIT;
