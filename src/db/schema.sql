-- Billable schema. Idempotent: safe to run on every boot.
-- Money is stored as integers in the currency's minor unit (paise, cents, ...).
-- Dates are ISO strings (YYYY-MM-DD) to avoid timezone drift.

CREATE TABLE IF NOT EXISTS users (
  id                   SERIAL PRIMARY KEY,
  email                TEXT NOT NULL UNIQUE,
  password_hash        TEXT NOT NULL,
  name                 TEXT NOT NULL DEFAULT '',
  business_name        TEXT NOT NULL DEFAULT '',
  business_email       TEXT NOT NULL DEFAULT '',
  business_address     TEXT NOT NULL DEFAULT '',
  tax_id               TEXT NOT NULL DEFAULT '',
  default_currency     TEXT NOT NULL DEFAULT 'INR',
  default_due_days     INTEGER NOT NULL DEFAULT 14,
  payment_instructions TEXT NOT NULL DEFAULT '',
  mcp_token            TEXT NOT NULL UNIQUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clients (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL DEFAULT '',
  address     TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS clients_user_name_uq ON clients (user_id, lower(name));

CREATE TABLE IF NOT EXISTS invoices (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id       INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
  number          TEXT NOT NULL,
  public_id       TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','paid','void')),
  currency        TEXT NOT NULL,
  issue_date      TEXT NOT NULL,
  due_date        TEXT NOT NULL,
  tax_label       TEXT NOT NULL DEFAULT 'Tax',
  tax_rate        NUMERIC(6,3) NOT NULL DEFAULT 0,
  discount_minor  INTEGER NOT NULL DEFAULT 0,
  subtotal_minor  INTEGER NOT NULL DEFAULT 0,
  tax_minor       INTEGER NOT NULL DEFAULT 0,
  total_minor     INTEGER NOT NULL DEFAULT 0,
  notes           TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT 'web' CHECK (source IN ('web','claude')),
  sent_at         TIMESTAMPTZ,
  paid_at         TIMESTAMPTZ,
  first_viewed_at TIMESTAMPTZ,
  view_count      INTEGER NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, number)
);
CREATE INDEX IF NOT EXISTS invoices_user_status_idx ON invoices (user_id, status);

CREATE TABLE IF NOT EXISTS invoice_items (
  id            SERIAL PRIMARY KEY,
  invoice_id    INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  description   TEXT NOT NULL,
  quantity      NUMERIC(12,3) NOT NULL,
  unit_price_minor INTEGER NOT NULL,
  amount_minor  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invoice_items_invoice_idx ON invoice_items (invoice_id, position);

CREATE TABLE IF NOT EXISTS invoice_events (
  id          SERIAL PRIMARY KEY,
  invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  actor       TEXT NOT NULL DEFAULT 'web',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invoice_events_invoice_idx ON invoice_events (invoice_id, created_at);
