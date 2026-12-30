export function isValidDeleteConfirmation(pending, senderJid, groupJid) {
  return !!pending &&
    pending.pending_action === 'delete' &&
    Number.isSafeInteger(Number(pending.pending_entity_id)) &&
    Number(pending.pending_entity_id) > 0 &&
    (pending.pending_entity_type === 'agent' || pending.pending_entity_type === 'supplier') &&
    pending.sender_jid === senderJid &&
    pending.group_jid === groupJid
}

export function getDeleteEntityTable(type) {
  if (type === 'agent') return { table: 'agents', foreignKey: 'agent_id' }
  if (type === 'supplier') return { table: 'suppliers', foreignKey: 'supplier_id' }
  throw new Error('نوع السجل غير صالح للحذف')
}
