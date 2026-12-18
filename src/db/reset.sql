-- Local-only convenience: wipe all simulator state. Do NOT run against shared staging.
DROP TABLE IF EXISTS gotisms_idempotency;
DROP TABLE IF EXISTS gotisms_messages;
DROP TABLE IF EXISTS gotisms_batches;
DROP TABLE IF EXISTS gotisms_rates;
DROP TABLE IF EXISTS gotisms_senders;
DROP TABLE IF EXISTS gotisms_wallets;
DROP TABLE IF EXISTS ipn_deliveries;
DROP TABLE IF EXISTS paystation_transactions;
DROP TABLE IF EXISTS api_keys;
