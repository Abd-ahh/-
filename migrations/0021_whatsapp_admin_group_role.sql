-- Explicitly distinguish the office's administrative group from generic bot groups.
ALTER TABLE whatsapp_groups ADD COLUMN is_admin_group INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_groups_one_admin_per_customer
  ON whatsapp_groups(customer_id) WHERE is_admin_group = 1;
