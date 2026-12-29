-- WhatsApp group administration: granular permissions and per-sender menu state.
-- The group owner remains whatsapp_groups.activated_by_jid; delegated
-- permissions are separate rows and can never replace that owner.

CREATE TABLE IF NOT EXISTS whatsapp_group_admin_permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  group_jid TEXT NOT NULL REFERENCES whatsapp_groups(group_jid) ON DELETE CASCADE,
  phone_jid TEXT NOT NULL,
  permission_key TEXT NOT NULL CHECK (permission_key IN (
    'agent.add', 'agent.update', 'agent.toggle', 'agent.delete',
    'supplier.add', 'supplier.update', 'supplier.toggle', 'supplier.delete',
    'permission.grant', 'permission.revoke'
  )),
  granted_by_jid TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(group_jid, phone_jid, permission_key)
);

CREATE INDEX IF NOT EXISTS idx_group_admin_permissions_lookup
  ON whatsapp_group_admin_permissions(group_jid, phone_jid, permission_key);

CREATE TABLE IF NOT EXISTS whatsapp_group_admin_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  group_jid TEXT NOT NULL REFERENCES whatsapp_groups(group_jid) ON DELETE CASCADE,
  sender_jid TEXT NOT NULL,
  current_menu TEXT NOT NULL DEFAULT 'main',
  pending_action TEXT,
  pending_entity_type TEXT,
  pending_entity_id INTEGER,
  pending_payload TEXT,
  expires_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(group_jid, sender_jid)
);

CREATE INDEX IF NOT EXISTS idx_group_admin_sessions_expiry
  ON whatsapp_group_admin_sessions(expires_at);
