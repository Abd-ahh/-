import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isPrimaryGroupManager,
  hasDelegatedPermission,
  canManageDelegatedPermissions
} from '../src/lib/groupAdminPolicy.mjs'

const manager = '96770000000@s.whatsapp.net'
const delegate = '96771111111@s.whatsapp.net'
const other = '96772222222@s.whatsapp.net'

test('only the original primary manager matches manager identity', () => {
  assert.equal(isPrimaryGroupManager(manager, manager), true)
  assert.equal(isPrimaryGroupManager(manager, delegate), false)
  assert.equal(isPrimaryGroupManager(null, manager), false)
  assert.equal(isPrimaryGroupManager('', manager), false)
})

test('delegated permission must match customer, group, phone, and exact action', () => {
  const rows = [
    { customer_id: 7, group_jid: 'office-a@g.us', phone_jid: delegate, permission_key: 'agent.add' }
  ]
  assert.equal(hasDelegatedPermission(rows, 7, 'office-a@g.us', delegate, 'agent.add'), true)
  assert.equal(hasDelegatedPermission(rows, 7, 'office-a@g.us', delegate, 'agent.delete'), false)
  assert.equal(hasDelegatedPermission(rows, 8, 'office-a@g.us', delegate, 'agent.add'), false)
  assert.equal(hasDelegatedPermission(rows, 7, 'office-b@g.us', delegate, 'agent.add'), false)
  assert.equal(hasDelegatedPermission(rows, 7, 'office-a@g.us', other, 'agent.add'), false)
})

test('delegated users cannot grant or revoke permissions', () => {
  assert.equal(canManageDelegatedPermissions(manager, manager), true)
  assert.equal(canManageDelegatedPermissions(manager, delegate), false)
  assert.equal(canManageDelegatedPermissions(null, manager), false)
})
