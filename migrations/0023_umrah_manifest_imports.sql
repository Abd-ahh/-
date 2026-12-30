CREATE TABLE IF NOT EXISTS umrah_manifest_import_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  group_jid TEXT NOT NULL,
  source_filename TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','approved','rejected')),
  entries_json TEXT NOT NULL,
  entry_count INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_umrah_manifest_batches_review
  ON umrah_manifest_import_batches(customer_id, status, created_at);

CREATE TABLE IF NOT EXISTS umrah_manifest_pilgrims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  source_group_jid TEXT NOT NULL,
  source_group_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  days_remaining INTEGER NOT NULL CHECK (days_remaining >= 0),
  classification TEXT NOT NULL CHECK (classification IN ('normal','danger','critical','emergency')),
  last_seen_batch_id INTEGER NOT NULL REFERENCES umrah_manifest_import_batches(id),
  last_updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(customer_id, source_group_jid, normalized_name)
);
CREATE INDEX IF NOT EXISTS idx_umrah_manifest_pilgrims_report
  ON umrah_manifest_pilgrims(customer_id, days_remaining DESC);
