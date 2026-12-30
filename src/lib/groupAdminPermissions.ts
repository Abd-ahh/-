import { isPrimaryGroupManager, hasDelegatedPermission, canManageDelegatedPermissions } from './groupAdminPolicy.mjs'
export type GroupAdminPermission =
  | 'agent.add' | 'agent.update' | 'agent.toggle' | 'agent.delete'
  | 'supplier.add' | 'supplier.update' | 'supplier.toggle' | 'supplier.delete'
  | 'permission.grant' | 'permission.revoke'

export type GroupAdminContext = {
  customer_id: number
  group_jid: string
  activated_by_jid: string | null
}

export async function getGroupAdminContext(DB: D1Database, groupJid: string) {
  return DB.prepare(
    `SELECT customer_id, group_jid, activated_by_jid
     FROM whatsapp_groups WHERE group_jid = ? AND is_admin_group = 1`
  ).bind(groupJid).first<GroupAdminContext>()
}

export async function hasGroupAdminPermission(
  DB: D1Database,
  group: GroupAdminContext,
  senderJid: string,
  permission: GroupAdminPermission
): Promise<boolean> {
  if (isPrimaryGroupManager(group.activated_by_jid, senderJid)) return true
  const row = await DB.prepare(
    `SELECT customer_id, group_jid, phone_jid, permission_key FROM whatsapp_group_admin_permissions
     WHERE customer_id = ? AND group_jid = ? AND phone_jid = ? AND permission_key = ?`
  ).bind(group.customer_id, group.group_jid, senderJid, permission).first<{
    customer_id: number; group_jid: string; phone_jid: string; permission_key: string
  }>()
  return row ? hasDelegatedPermission([row], group.customer_id, group.group_jid, senderJid, permission) : false
}

export async function grantGroupAdminPermission(
  DB: D1Database,
  group: GroupAdminContext,
  actorJid: string,
  targetJid: string,
  permission: GroupAdminPermission
) {
  if (!canManageDelegatedPermissions(group.activated_by_jid, actorJid)) {
    throw new Error('فقط المدير الرئيسي يستطيع منح الصلاحيات')
  }
  if (!targetJid || targetJid === group.activated_by_jid) {
    throw new Error('رقم المفوض غير صالح')
  }
  // Keep the permission change and its audit record in one D1 transaction.
  // If either statement fails, neither change is committed.
  await DB.batch([
    DB.prepare(
      `INSERT INTO whatsapp_group_admin_permissions
         (customer_id, group_jid, phone_jid, permission_key, granted_by_jid)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(group_jid, phone_jid, permission_key) DO NOTHING`
    ).bind(group.customer_id, group.group_jid, targetJid, permission, actorJid),
    DB.prepare(
      `INSERT INTO audit_log (actor_type, actor_label, action, entity_type, details)
       VALUES ('customer', ?, 'group_permission.grant', 'whatsapp_group', ?)`
    ).bind(actorJid, JSON.stringify({ group_jid: group.group_jid, target_jid: targetJid, permission }))
  ])
}

export async function revokeGroupAdminPermission(
  DB: D1Database,
  group: GroupAdminContext,
  actorJid: string,
  targetJid: string,
  permission: GroupAdminPermission
) {
  if (!canManageDelegatedPermissions(group.activated_by_jid, actorJid)) {
    throw new Error('فقط المدير الرئيسي يستطيع سحب الصلاحيات')
  }
  // Keep revocation and its audit record atomic for the same reason as grants.
  await DB.batch([
    DB.prepare(
      `DELETE FROM whatsapp_group_admin_permissions
       WHERE customer_id = ? AND group_jid = ? AND phone_jid = ? AND permission_key = ?`
    ).bind(group.customer_id, group.group_jid, targetJid, permission),
    DB.prepare(
      `INSERT INTO audit_log (actor_type, actor_label, action, entity_type, details)
       VALUES ('customer', ?, 'group_permission.revoke', 'whatsapp_group', ?)`
    ).bind(actorJid, JSON.stringify({ group_jid: group.group_jid, target_jid: targetJid, permission }))
  ])
}
