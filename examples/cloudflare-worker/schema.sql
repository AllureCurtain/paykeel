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
  provider_order_id TEXT,
  status            TEXT NOT NULL,
  amount            INTEGER,
  currency          TEXT,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paykeel_subscriptions (
  subscription_id      TEXT PRIMARY KEY,
  provider             TEXT NOT NULL,
  customer_id          TEXT,
  status               TEXT NOT NULL,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  current_period_end   TEXT,
  updated_at           TEXT NOT NULL
);
