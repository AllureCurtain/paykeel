-- Paykeel Cloudflare Worker example D1 schema.
-- Apply with: wrangler d1 execute <DATABASE_NAME> --file=./schema.sql

CREATE TABLE IF NOT EXISTS paykeel_webhook_events (
  provider    TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  event_type  TEXT NOT NULL,
  order_id    TEXT,
  refund_id   TEXT,
  amount      INTEGER,
  currency    TEXT,
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE IF NOT EXISTS paykeel_ledger_entries (
  provider    TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  event_type  TEXT NOT NULL,
  order_id    TEXT,
  refund_id   TEXT,
  amount      INTEGER,
  currency    TEXT,
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE IF NOT EXISTS paykeel_orders (
  order_id          TEXT PRIMARY KEY,
  provider          TEXT NOT NULL,
  user_id           TEXT,
  sku               TEXT,
  entitlement_days  INTEGER NOT NULL DEFAULT 0 CHECK (entitlement_days >= 0),
  provider_order_id TEXT,
  subscription_id   TEXT,
  status            TEXT NOT NULL,
  amount            INTEGER,
  currency          TEXT,
  refunded_amount   INTEGER NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  settled_event_id  TEXT,
  paid_at           TEXT,
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS paykeel_orders_user_created
  ON paykeel_orders (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS paykeel_orders_pending_updated
  ON paykeel_orders (status, updated_at);

CREATE TABLE IF NOT EXISTS paykeel_entitlements (
  user_id      TEXT PRIMARY KEY,
  expires_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS paykeel_subscriptions (
  subscription_id      TEXT NOT NULL,
  provider             TEXT NOT NULL,
  user_id              TEXT,
  customer_id          TEXT,
  status               TEXT NOT NULL,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  current_period_end   TEXT,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (provider, subscription_id)
);

CREATE TABLE IF NOT EXISTS paykeel_risk_events (
  provider    TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  order_id    TEXT,
  event_type  TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);
