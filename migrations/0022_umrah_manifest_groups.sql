-- Dedicated WhatsApp groups for Umrah residence-day manifests.
-- Tokens are stored as SHA-256 hashes and can be redeemed once within 24 hours.
CREATE TABLE IF NOT EXISTS umrah_manifest_group_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  admin_group_jid TEXT NOT NULL,
  created_by_jid TEXT NOT NULL,
  group_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at DATETIME NOT NULL,
  consumed_at DATETIME,
  consumed_group_jid TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_umrah_manifest_tokens_pending
  ON umrah_manifest_group_tokens(customer_id, consumed_at, expires_at);

CREATE TABLE IF NOT EXISTS umrah_manifest_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  group_jid TEXT NOT NULL UNIQUE,
  group_name TEXT NOT NULL,
  token_id INTEGER NOT NULL UNIQUE REFERENCES umrah_manifest_group_tokens(id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  approved_by_jid TEXT NOT NULL,
  approved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_umrah_manifest_groups_customer
  ON umrah_manifest_groups(customer_id, is_active);
