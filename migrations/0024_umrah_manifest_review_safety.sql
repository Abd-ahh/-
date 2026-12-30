-- Preserve every approved source row and flag same-name matches instead of silently merging people.
CREATE TABLE IF NOT EXISTS umrah_manifest_pilgrim_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  pilgrim_id INTEGER NOT NULL REFERENCES umrah_manifest_pilgrims(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES umrah_manifest_import_batches(id),
  previous_days_remaining INTEGER,
  new_days_remaining INTEGER NOT NULL CHECK (new_days_remaining >= 0),
  action TEXT NOT NULL CHECK (action IN ('created','confirmed_update')),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_umrah_manifest_history_pilgrim
  ON umrah_manifest_pilgrim_history(customer_id, pilgrim_id, created_at DESC);

CREATE TABLE IF NOT EXISTS umrah_manifest_name_conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES umrah_manifest_import_batches(id),
  source_group_jid TEXT NOT NULL,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  days_remaining INTEGER NOT NULL CHECK (days_remaining >= 0),
  existing_pilgrim_id INTEGER NOT NULL REFERENCES umrah_manifest_pilgrims(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','updated','rejected')),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_umrah_manifest_conflicts_review
  ON umrah_manifest_name_conflicts(customer_id, status, created_at);
