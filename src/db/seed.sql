-- Seed data for ext-svc-sims. Safe to run repeatedly: INSERT OR IGNORE never clobbers state.
-- All credentials below are FAKE simulator credentials.

-- PayStation merchants: docs example merchant + PayStation's public sandbox test merchant.
INSERT OR IGNORE INTO api_keys (vendor, key, secret, customer_id, label, enabled, created_at) VALUES
  ('paystation', '204-16537301811', 'gamepass', NULL, 'PayStation docs example merchant', 1, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('paystation', '104-1653730183', 'gamecoderstorepass', NULL, 'PayStation public sandbox test merchant', 1, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- GotiSMS account + test API key.
INSERT OR IGNORE INTO api_keys (vendor, key, secret, customer_id, label, enabled, created_at) VALUES
  ('gotisms', 'gs_live_sim_ess_0001', NULL, '11111111-2222-4333-8444-555555555555', 'GotiSMS sim test key', 1, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- GotiSMS wallet: 499.20 BDT available, low balance threshold 100.00 BDT.
INSERT OR IGNORE INTO gotisms_wallets (customer_id, available_minor, reserved_minor, low_balance_threshold_minor, credit_limit_minor) VALUES
  ('11111111-2222-4333-8444-555555555555', 49920, 0, 10000, NULL);

-- GotiSMS sender IDs. Masked senders are only reachable on their assigned networks.
INSERT OR IGNORE INTO gotisms_senders (customer_id, value, label, masked, allowed_networks) VALUES
  ('11111111-2222-4333-8444-555555555555', 'NON-MASKING', 'Default Non-Masking', 0, NULL),
  ('11111111-2222-4333-8444-555555555555', 'GOTITEST', 'GOTITEST', 1, 'grameenphone,robi'),
  ('11111111-2222-4333-8444-555555555555', 'ACMETRADE', 'ACMETRADE', 1, 'grameenphone,robi,airtel,banglalink');

-- GotiSMS price list (poisha per 160-char segment). First three match the public docs example.
INSERT OR IGNORE INTO gotisms_rates (category, masked, label, rate_minor) VALUES
  ('otp', 0, 'OTP non-masking', 50),
  ('transactional', 0, 'Transactional non-masking', 40),
  ('promotional', 1, 'Promotional masking', 25),
  ('otp', 1, 'OTP masking', 60),
  ('transactional', 1, 'Transactional masking', 45),
  ('promotional', 0, 'Promotional non-masking', 30);
