import test from 'node:test'
import assert from 'node:assert/strict'
import { handleGroupAdminMenuText } from '../src/lib/groupAdminMenu.ts'

function makeDb(currentMenu = null) {
  const writes = []
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this },
        async first() {
          if (sql.includes('FROM whatsapp_groups')) {
            return { customer_id: 7, group_jid: 'office@g.us', activated_by_jid: '96770000000@s.whatsapp.net' }
          }
          if (sql.includes('FROM whatsapp_group_admin_sessions')) {
            return currentMenu ? { current_menu: currentMenu } : null
          }
          return null
        },
        async all() { return { results: [{ id: 12, name: 'وكيل تجريبي', phone: '96770000000', is_active: 1 }] } },
        async run() { writes.push({ sql, values: this.values }); return { success: true } }
      }
      return statement
    }
  }
  return { db, writes }
}

const group = 'office@g.us'
const manager = '96770000000@s.whatsapp.net'

test('opens the approved main menu and persists main state', async () => {
  const { db, writes } = makeDb()
  const reply = await handleGroupAdminMenuText(db, group, manager, 'القائمة')
  assert.match(reply || '', /1️⃣ الوكلاء/)
  assert.match(reply || '', /6️⃣ الموظفون \(تحت التطوير\)/)
  assert.equal(writes.length, 1)
  assert.match(writes[0].sql, /whatsapp_group_admin_sessions/)
})

test('main menu numbers open the matching section', async () => {
  const { db } = makeDb('main')
  assert.match((await handleGroupAdminMenuText(db, group, manager, '1')) || '', /إدارة الوكلاء/)
  assert.match((await handleGroupAdminMenuText(db, group, manager, '2')) || '', /إدارة الخدمات/)
  assert.match((await handleGroupAdminMenuText(db, group, manager, '3')) || '', /متابعة المعتمرين/)
  assert.match((await handleGroupAdminMenuText(db, group, manager, '4')) || '', /إدارة الموردين/)
  assert.match((await handleGroupAdminMenuText(db, group, manager, '5')) || '', /الإعدادات/)
})

test('employees section remains explicitly under development', async () => {
  const { db } = makeDb('main')
  assert.equal(await handleGroupAdminMenuText(db, group, manager, '6'), 'قسم الموظفين تحت التطوير حالياً.')
})

test('zero returns to the main menu from a submenu', async () => {
  const { db } = makeDb('agents')
  const reply = await handleGroupAdminMenuText(db, group, manager, '0')
  assert.match(reply || '', /القائمة الرئيسية/)
  assert.match(reply || '', /1️⃣ الوكلاء/)
})

test('services menu opens its service-control submenu', async () => {
  const { db } = makeDb('services')
  assert.match((await handleGroupAdminMenuText(db, group, manager, '5')) || '', /إدارة تفعيل وإيقاف الخدمات/)
})

test('does not swallow existing text CRUD commands while a menu is open', async () => {
  const { db } = makeDb('agents')
  assert.equal(await handleGroupAdminMenuText(db, group, manager, 'الوكلاء'), null)
  assert.equal(await handleGroupAdminMenuText(db, group, manager, 'إضافة وكيل أحمد | 96770000000'), null)
  assert.equal(await handleGroupAdminMenuText(db, group, manager, 'صلاحيات'), null)
})

test('rejects numeric options outside the selected menu range', async () => {
  const { db } = makeDb('services')
  assert.match((await handleGroupAdminMenuText(db, group, manager, '6')) || '', /الرقم غير موجود/)
})


test('agent menu option 2 displays the existing agent records', async () => {
  const { db } = makeDb('agents')
  const reply = await handleGroupAdminMenuText(db, group, manager, '2')
  assert.match(reply || '', /وكيل تجريبي/)
  assert.match(reply || '', /12/)
})

test('supplier menu option 2 displays the existing supplier records', async () => {
  const { db } = makeDb('suppliers')
  const reply = await handleGroupAdminMenuText(db, group, manager, '2')
  assert.match(reply || '', /وكيل تجريبي/)
})

test('agent group-link option shows existing activation-code records', async () => {
  const { db } = makeDb('agents')
  const reply = await handleGroupAdminMenuText(db, group, manager, '5')
  assert.match(reply || '', /رموز ربط مجموعات وكيل/)
  assert.match(reply || '', /أرسل رمز التفعيل/)
})

test('agent account summary is explicitly a transaction activity report, not financial totals', async () => {
  const { db } = makeDb('agents')
  const reply = await handleGroupAdminMenuText(db, group, manager, '7')
  assert.match(reply || '', /ملخص معاملات كل وكيل/)
  assert.match(reply || '', /ليس كشفاً مالياً/)
})

test('supplier transaction view is connected to the existing transaction table', async () => {
  const { db } = makeDb('suppliers')
  const reply = await handleGroupAdminMenuText(db, group, manager, '8')
  assert.match(reply || '', /آخر معاملات مورد/)
})

test('delegated member cannot read activation codes or office-wide agent/supplier reports', async () => {
  const { db } = makeDb('agents')
  const reply = await handleGroupAdminMenuText(db, group, '96771111111@s.whatsapp.net', '8')
  assert.match(reply || '', /متاح للمدير الرئيسي فقط/)
})
