import test from 'node:test'
import assert from 'node:assert/strict'
import {
  grantGroupAdminPermission,
  revokeGroupAdminPermission
} from '../src/lib/groupAdminPermissions.ts'

const manager = '96770000000@s.whatsapp.net'
const delegate = '96771111111@s.whatsapp.net'
const group = {
  customer_id: 7,
  group_jid: 'office-a@g.us',
  activated_by_jid: manager
}

function makeDb() {
  const batches = []
  const db = {
    prepare(sql) {
      return {
        sql,
        values: [],
        bind(...values) {
          this.values = values
          return this
        }
      }
    },
    async batch(statements) {
      batches.push(statements)
      return statements.map(() => ({ success: true }))
    }
  }
  return { db, batches }
}

test('grant writes permission and audit together in one D1 batch', async () => {
  const { db, batches } = makeDb()
  await grantGroupAdminPermission(db, group, manager, delegate, 'agent.add')

  assert.equal(batches.length, 1)
  assert.equal(batches[0].length, 2)
  assert.match(batches[0][0].sql, /INSERT INTO whatsapp_group_admin_permissions/)
  assert.match(batches[0][1].sql, /group_permission\.grant/)
})

test('revoke writes deletion and audit together in one D1 batch', async () => {
  const { db, batches } = makeDb()
  await revokeGroupAdminPermission(db, group, manager, delegate, 'agent.add')

  assert.equal(batches.length, 1)
  assert.equal(batches[0].length, 2)
  assert.match(batches[0][0].sql, /DELETE FROM whatsapp_group_admin_permissions/)
  assert.match(batches[0][1].sql, /group_permission\.revoke/)
})

test('delegated administrators cannot grant or revoke permissions', async () => {
  const { db, batches } = makeDb()
  await assert.rejects(
    grantGroupAdminPermission(db, group, delegate, manager, 'agent.add'),
    /فقط المدير الرئيسي/
  )
  await assert.rejects(
    revokeGroupAdminPermission(db, group, delegate, manager, 'agent.add'),
    /فقط المدير الرئيسي/
  )
  assert.equal(batches.length, 0)
})
