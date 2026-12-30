export function isPrimaryGroupManager(primaryJid, senderJid) {
  return typeof primaryJid === 'string' && primaryJid.length > 0 && primaryJid === senderJid
}

export function hasDelegatedPermission(rows, customerId, groupJid, senderJid, permission) {
  return rows.some(row =>
    row.customer_id === customerId &&
    row.group_jid === groupJid &&
    row.phone_jid === senderJid &&
    row.permission_key === permission
  )
}

export function canManageDelegatedPermissions(primaryJid, actorJid) {
  return isPrimaryGroupManager(primaryJid, actorJid)
}
