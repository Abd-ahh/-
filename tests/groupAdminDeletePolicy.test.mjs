import test from 'node:test'
import assert from 'node:assert/strict'
import { isValidDeleteConfirmation, getDeleteEntityTable } from '../src/lib/groupAdminDeletePolicy.mjs'

const base = {
  pending_action: 'delete',
  pending_entity_type: 'agent',
  pending_entity_id: 14,
  sender_jid: '96770000000@s.whatsapp.net',
  group_jid: 'office-a@g.us'
}

test('delete confirmation is scoped to the requesting sender and admin group', () => {
  assert.equal(isValidDeleteConfirmation(base, base.sender_jid, base.group_jid), true)
  assert.equal(isValidDeleteConfirmation(base, '96771111111@s.whatsapp.net', base.group_jid), false)
  assert.equal(isValidDeleteConfirmation(base, base.sender_jid, 'office-b@g.us'), false)
})

test('delete confirmation rejects expired-flow shapes and invalid entity identifiers', () => {
  assert.equal(isValidDeleteConfirmation(null, base.sender_jid, base.group_jid), false)
  assert.equal(isValidDeleteConfirmation({ ...base, pending_action: 'update' }, base.sender_jid, base.group_jid), false)
  assert.equal(isValidDeleteConfirmation({ ...base, pending_entity_type: 'customer' }, base.sender_jid, base.group_jid), false)
  assert.equal(isValidDeleteConfirmation({ ...base, pending_entity_id: 0 }, base.sender_jid, base.group_jid), false)
  assert.equal(isValidDeleteConfirmation({ ...base, pending_entity_id: 'abc' }, base.sender_jid, base.group_jid), false)
})

test('delete table mapping is restricted to known entity types', () => {
  assert.deepEqual(getDeleteEntityTable('agent'), { table: 'agents', foreignKey: 'agent_id' })
  assert.deepEqual(getDeleteEntityTable('supplier'), { table: 'suppliers', foreignKey: 'supplier_id' })
  assert.throws(() => getDeleteEntityTable('customer'), /نوع السجل غير صالح/)
})
