-- ext-svc-sims schema (Cloudflare D1 / SQLite).
-- Idempotent: safe to run repeatedly. All timestamps are epoch milliseconds (UTC).
-- Money for GotiSMS is stored as integer poisha (minor units), never floats.

CREATE TABLE IF NOT EXISTS api_keys (
  vendor TEXT NOT NULL,              -- paystation | gotisms
  key TEXT NOT NULL,                 -- paystation: merchantId; gotisms: bearer API key
  secret TEXT,                       -- paystation: password; gotisms: NULL
  customer_id TEXT,                  -- gotisms: account id; paystation: NULL
  label TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (vendor, key)
);

-- ---------------------------------------------------------------------------
-- PayStation BD simulator
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS paystation_transactions (
  id TEXT PRIMARY KEY,
  invoice_number TEXT NOT NULL,
  merchant_id TEXT NOT NULL,
  payment_amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  pay_with_charge INTEGER NOT NULL DEFAULT 0,
  reference TEXT,
  cust_name TEXT NOT NULL,
  cust_phone TEXT NOT NULL,
  cust_email TEXT NOT NULL,
  cust_address TEXT,
  callback_url TEXT NOT NULL,
  checkout_items TEXT,
  opt_a TEXT,
  opt_b TEXT,
  opt_c TEXT,
  emi INTEGER NOT NULL DEFAULT 0,
  checkout_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing', -- processing | success | failed | refund
  channel TEXT,                              -- quick | card | mfs (checkout flow used; nullable for legacy rows)
  failure_reason TEXT,                       -- reason shown on declined checkout page for failed transactions
  trx_id TEXT,
  payment_method TEXT,                       -- canonical id: bkash | nagad | rocket | upay | mastercard | visa
  payer_mobile_no TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  paid_at INTEGER,
  UNIQUE (merchant_id, invoice_number)
);
CREATE INDEX IF NOT EXISTS idx_ps_txn_merchant_created ON paystation_transactions(merchant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_ps_txn_trx_id ON paystation_transactions(trx_id);

CREATE TABLE IF NOT EXISTS ipn_deliveries (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  url TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | retrying | delivered | failed
  next_attempt_at INTEGER,
  last_http_status INTEGER,
  last_response TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ipn_due ON ipn_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_ipn_txn ON ipn_deliveries(transaction_id, created_at);

-- ---------------------------------------------------------------------------
-- GotiSMS simulator
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS gotisms_wallets (
  customer_id TEXT PRIMARY KEY,
  available_minor INTEGER NOT NULL,
  reserved_minor INTEGER NOT NULL DEFAULT 0,
  low_balance_threshold_minor INTEGER NOT NULL DEFAULT 10000,
  credit_limit_minor INTEGER
);

CREATE TABLE IF NOT EXISTS gotisms_senders (
  customer_id TEXT NOT NULL,
  value TEXT NOT NULL,
  label TEXT NOT NULL,
  masked INTEGER NOT NULL DEFAULT 0,
  allowed_networks TEXT,             -- comma separated; NULL = all networks
  PRIMARY KEY (customer_id, value)
);

CREATE TABLE IF NOT EXISTS gotisms_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  masked INTEGER NOT NULL,
  label TEXT NOT NULL,
  rate_minor INTEGER NOT NULL,
  UNIQUE (category, masked)
);

CREATE TABLE IF NOT EXISTS gotisms_batches (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  kind TEXT NOT NULL,                -- send | scheduled | campaign
  title TEXT,
  category TEXT NOT NULL,            -- transactional | otp | promotional
  sender_id TEXT NOT NULL,
  message TEXT NOT NULL,
  recipients_json TEXT NOT NULL,
  status TEXT NOT NULL,              -- sent | failed | scheduled | pending | cancelled | rejected
  accepted INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  charged_minor INTEGER NOT NULL DEFAULT 0,
  reserved_minor INTEGER NOT NULL DEFAULT 0,
  notice TEXT,
  run_at INTEGER,                    -- scheduled execution / campaign auto-approval time
  executed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gotisms_batches_customer_created ON gotisms_batches(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gotisms_batches_due ON gotisms_batches(status, kind, run_at);

CREATE TABLE IF NOT EXISTS gotisms_messages (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  msisdn TEXT NOT NULL,              -- normalized: 8801XXXXXXXXX (invalid inputs keep trimmed raw)
  operator TEXT,                     -- grameenphone | robi | airtel | banglalink | teletalk | other
  sender_id TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT,
  message TEXT NOT NULL,
  status TEXT NOT NULL,              -- queued | sent | delivered | rejected
  supplier_status TEXT,              -- SUCCESS for network-accepted messages
  charged_minor INTEGER NOT NULL DEFAULT 0,
  segments INTEGER NOT NULL DEFAULT 1,
  detail TEXT,
  deliver_at INTEGER,                -- when DLR flips sent -> delivered; NULL = stays sent / n/a
  delivered_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gotisms_messages_batch ON gotisms_messages(batch_id);
CREATE INDEX IF NOT EXISTS idx_gotisms_messages_customer_created ON gotisms_messages(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gotisms_messages_due ON gotisms_messages(status, deliver_at);

CREATE TABLE IF NOT EXISTS gotisms_idempotency (
  customer_id TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (customer_id, idem_key)
);
