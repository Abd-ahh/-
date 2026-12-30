import { getGroupAdminContext, hasGroupAdminPermission, type GroupAdminPermission } from './groupAdminPermissions'
import { getDeleteEntityTable, isValidDeleteConfirmation } from './groupAdminDeletePolicy.mjs'

type EntityType = 'agent' | 'supplier'
const labels: Record<EntityType, string> = { agent: 'وكيل', supplier: 'مورد' }

export { isGroupAdminCrudCommand } from './groupAdminCommandMatcher.mjs'
import { isGroupAdminCrudCommand } from './groupAdminCommandMatcher.mjs'

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function splitFields(value: string): [string, string] {
  const parts = value.split('|').map(v => v.trim())
  return [parts[0] || '', parts[1] || '']
}

async function generateUniqueCode(DB: D1Database): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = crypto.randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()
    const existing = await DB.prepare(
      `SELECT 1 AS found FROM agents WHERE activation_code = ? OR deactivation_code = ?
       UNION ALL
       SELECT 1 AS found FROM suppliers WHERE activation_code = ? OR deactivation_code = ?
       LIMIT 1`
    ).bind(code, code, code, code).first<{found:number}>()
    if (!existing) return code
  }
  throw new Error('تعذر إنشاء رمز فريد، حاول مرة أخرى.')
}

async function audit(DB: D1Database, actor: string, action: string, entityType: string, entityId: number | null, details: unknown) {
  await DB.prepare(
    `INSERT INTO audit_log (actor_type, actor_label, action, entity_type, entity_id, details)
     VALUES ('customer', ?, ?, ?, ?, ?)`
  ).bind(actor, action, entityType, entityId, JSON.stringify(details)).run()
}

async function saveSession(DB: D1Database, group: any, sender: string, pendingAction: string | null, entityType: string | null, entityId: number | null, payload: string | null) {
  await DB.prepare(
    `INSERT INTO whatsapp_group_admin_sessions
       (customer_id, group_jid, sender_jid, current_menu, pending_action, pending_entity_type, pending_entity_id, pending_payload, expires_at, updated_at)
     VALUES (?, ?, ?, 'main', ?, ?, ?, ?, datetime('now', '+30 minutes'), datetime('now'))
     ON CONFLICT(group_jid, sender_jid) DO UPDATE SET
       pending_action=excluded.pending_action, pending_entity_type=excluded.pending_entity_type,
       pending_entity_id=excluded.pending_entity_id, pending_payload=excluded.pending_payload,
       expires_at=excluded.expires_at, updated_at=datetime('now')`
  ).bind(group.customer_id, group.group_jid, sender, pendingAction, entityType, entityId, payload).run()
}

async function clearSession(DB: D1Database, groupJid: string, sender: string) {
  await DB.prepare('DELETE FROM whatsapp_group_admin_sessions WHERE group_jid=? AND sender_jid=?').bind(groupJid, sender).run()
}

async function has(DB: D1Database, group: any, sender: string, permission: GroupAdminPermission) {
  return hasGroupAdminPermission(DB, group, sender, permission)
}

async function listRows(DB: D1Database, customerId: number, type: EntityType) {
  const table = type === 'agent' ? 'agents' : 'suppliers'
  return DB.prepare(`SELECT id, name, phone, is_active FROM ${table} WHERE customer_id=? ORDER BY name COLLATE NOCASE`)
    .bind(customerId).all<{id:number;name:string;phone:string|null;is_active:number}>()
}

async function deleteEntity(DB: D1Database, customerId: number, type: EntityType, id: number, actor: string) {
  const { table, foreignKey: column } = getDeleteEntityTable(type)
  const entity = await DB.prepare(`SELECT id, name FROM ${table} WHERE id=? AND customer_id=?`).bind(id, customerId).first<{id:number;name:string}>()
  if (!entity) throw new Error('السجل غير موجود في مكتبك.')
  const txs = await DB.prepare(`SELECT id, transaction_code FROM transactions WHERE customer_id=? AND ${column}=?`)
    .bind(customerId, id).all<{id:number;transaction_code:string}>()
  if ((txs.results || []).length > 0) {
    throw new Error(`لا يمكن حذف ${labels[type]} لديه معاملات مرتبطة. أوقف السجل بدلاً من حذفه حتى لا تضيع سجلات المعاملات.`)
  }
  await DB.batch([
    DB.prepare(
      `INSERT INTO audit_log (actor_type, actor_label, action, entity_type, entity_id, details)
       VALUES ('customer', ?, ?, ?, ?, ?)`
    ).bind(actor, type + '.delete', type, id, JSON.stringify({ name: entity.name, deleted_transaction_count: 0 })),
    DB.prepare(`DELETE FROM ${table} WHERE id=? AND customer_id=?`).bind(id, customerId)
  ])
  return 0
}

export async function handleGroupAdminCrudText(DB: D1Database, groupJid: string, senderJid: string, messageText: string): Promise<string | null> {
  const text = messageText.trim()
  const group = await getGroupAdminContext(DB, groupJid)
  if (!group) return null
  if (!isGroupAdminCrudCommand(text)) return null

  const pending = await DB.prepare(
    `SELECT pending_action, pending_entity_type, pending_entity_id, pending_payload, sender_jid, group_jid
     FROM whatsapp_group_admin_sessions WHERE group_jid=? AND sender_jid=? AND expires_at > datetime('now')`
  ).bind(groupJid, senderJid).first<any>()

  if (text === 'إلغاء' || text === 'رجوع') {
    await clearSession(DB, groupJid, senderJid)
    return 'تم إلغاء الخطوة الحالية والعودة للقائمة الرئيسية.'
  }

  if (text === 'قائمة الإدارة') {
    return 'إدارة المكتب:\n1. الوكلاء\n2. الموردون\nأرسل «الوكلاء» أو «الموردون» لعرض السجلات.'
  }

  if (text === 'تأكيد الحذف') {
    if (!isValidDeleteConfirmation(pending, senderJid, groupJid)) {
      return 'لا توجد عملية حذف معلّقة للتأكيد.'
    }
    const type = pending.pending_entity_type as EntityType
    const permission = (type + '.delete') as GroupAdminPermission
    if (!(await has(DB, group, senderJid, permission))) return '⛔ لا تملك صلاحية الحذف.'
    try {
      const count = await deleteEntity(DB, group.customer_id, type, Number(pending.pending_entity_id), senderJid)
      await clearSession(DB, groupJid, senderJid)
      return `✅ تم حذف ${labels[type]} وسجلات معاملاته المرتبطة (${count} معاملة).`
    } catch (e:any) { return `⚠️ تعذر الحذف: ${e.message}` }
  }

  if (text === 'الوكلاء' || text === 'الموردون') {
    if (senderJid !== group.activated_by_jid) return '⛔ عرض قوائم الوكلاء والموردين متاح للمدير الرئيسي فقط.'
    const type: EntityType = text === 'الوكلاء' ? 'agent' : 'supplier'
    const rows = await listRows(DB, group.customer_id, type)
    if (!rows.results?.length) return `لا توجد سجلات ${labels[type]} حالياً.\nلإضافة سجل: إضافة ${labels[type]} الاسم | رقم الهاتف`
    return [`📋 قائمة ${text}:`, ...(rows.results || []).map(r => `${r.id}. ${r.name} | ${r.phone || 'دون هاتف'} | ${r.is_active ? 'نشط' : 'معطل'}`)].join('\n')
  }

  const add = /^(إضافة) (وكيل|مورد) (.+)$/.exec(text)
  if (add) {
    const type: EntityType = add[2] === 'وكيل' ? 'agent' : 'supplier'
    if (!(await has(DB, group, senderJid, (type + '.add') as GroupAdminPermission))) return '⛔ لا تملك صلاحية الإضافة.'
    const [name, phone] = splitFields(add[3])
    if (!name) return 'اكتب الاسم بعد الأمر. مثال: إضافة وكيل أحمد | 9677XXXXXXX'
    const table = type === 'agent' ? 'agents' : 'suppliers'
    const activationCode = await generateUniqueCode(DB)
    const deactivationCode = await generateUniqueCode(DB)
    const result = await DB.prepare(`INSERT INTO ${table} (customer_id, name, phone, activation_code, deactivation_code) VALUES (?, ?, ?, ?, ?)`)
      .bind(group.customer_id, name, phone || null, activationCode, deactivationCode).run()
    const id = Number(result.meta.last_row_id)
    await audit(DB, senderJid, type + '.create', type, id, {name, phone: phone || null, activation_code: activationCode})
    return `✅ تمت إضافة ${labels[type]} «${name}» برقم داخلي ${id}.\nرمز ربط مجموعته: ${activationCode}\nرمز إلغاء الربط: ${deactivationCode}`
  }

  const reissue = /^إصدار رمز ربط (وكيل|مورد) ([1-9]\\d*)$/.exec(text)
  if (reissue) {
    if (senderJid !== group.activated_by_jid) return '⛔ إصدار رموز الربط متاح للمدير الرئيسي فقط.'
    const type: EntityType = reissue[1] === 'وكيل' ? 'agent' : 'supplier'
    const id = parseId(reissue[2]); if (!id) return 'رقم السجل غير صحيح.'
    const table = type === 'agent' ? 'agents' : 'suppliers'
    const entity = await DB.prepare(
      `SELECT id, name, activation_code, conversation_key, is_active FROM ${table} WHERE id=? AND customer_id=?`
    ).bind(id, group.customer_id).first<{id:number;name:string;activation_code:string|null;conversation_key:string|null;is_active:number}>()
    if (!entity) return 'لم يتم العثور على السجل داخل مكتبك.'
    if (!entity.is_active) return '⛔ لا يمكن إصدار رمز ربط لسجل معطل. فعّله أولاً.'
    if (entity.conversation_key) return '⛔ هذا السجل مرتبط بمجموعة حالياً. ألغِ الربط من مجموعته أولاً.'
    if (entity.activation_code) return 'يوجد رمز تفعيل صالح لهذا السجل بالفعل. استخدم الرمز الحالي ولا تنشئ رمزاً آخر.'
    const activationCode = await generateUniqueCode(DB)
    const updated = await DB.prepare(
      `UPDATE ${table} SET activation_code=?, updated_at=datetime('now') WHERE id=? AND customer_id=? AND is_active=1 AND conversation_key IS NULL AND activation_code IS NULL`
    ).bind(activationCode, id, group.customer_id).run()
    if (!updated.meta.changes) return '⛔ تعذر إصدار الرمز بسبب تغيير حالة السجل. حدّث القائمة وحاول مجدداً.'
    await audit(DB, senderJid, type + '.activation_code.reissue', type, id, { name: entity.name })
    return `✅ تم إصدار رمز ربط جديد لـ${labels[type]} «${entity.name}»:\n${activationCode}\nهذا الرمز خاص بهذا السجل ويُستخدم مرة واحدة داخل مجموعته فقط.`
  }
  const edit = /^تعديل (وكيل|مورد) (\d+) (.+)$/.exec(text)
  if (edit) {
    const type: EntityType = edit[1] === 'وكيل' ? 'agent' : 'supplier'
    if (!(await has(DB, group, senderJid, (type + '.update') as GroupAdminPermission))) return '⛔ لا تملك صلاحية التعديل.'
    const id = parseId(edit[2]); if (!id) return 'رقم السجل غير صحيح.'
    const [name, phone] = splitFields(edit[3])
    if (!name) return 'اسم الوكيل أو المورد مطلوب ولا يمكن تركه فارغاً.'
    const table = type === 'agent' ? 'agents' : 'suppliers'
    const result = await DB.prepare(`UPDATE ${table} SET name=?, phone=?, updated_at=datetime('now') WHERE id=? AND customer_id=?`)
      .bind(name, phone || null, id, group.customer_id).run()
    if (!result.meta.changes) return 'لم يتم العثور على السجل داخل مكتبك.'
    await audit(DB, senderJid, type + '.update', type, id, {name, phone: phone || null})
    return `✅ تم تحديث بيانات ${labels[type]} رقم ${id}.`
  }

  const toggle = /^(تفعيل|تعطيل) (وكيل|مورد) (\d+)$/.exec(text)
  if (toggle) {
    const type: EntityType = toggle[2] === 'وكيل' ? 'agent' : 'supplier'
    if (!(await has(DB, group, senderJid, (type + '.toggle') as GroupAdminPermission))) return '⛔ لا تملك صلاحية التفعيل والتعطيل.'
    const id = parseId(toggle[3]); if (!id) return 'رقم السجل غير صحيح.'
    const table = type === 'agent' ? 'agents' : 'suppliers'
    const active = toggle[1] === 'تفعيل' ? 1 : 0
    const result = await DB.prepare(`UPDATE ${table} SET is_active=?, updated_at=datetime('now') WHERE id=? AND customer_id=?`)
      .bind(active, id, group.customer_id).run()
    if (!result.meta.changes) return 'لم يتم العثور على السجل داخل مكتبك.'
    await audit(DB, senderJid, type + '.toggle', type, id, {is_active: active})
    return `✅ تم ${toggle[1]} ${labels[type]} رقم ${id}.`
  }

  const del = /^حذف (وكيل|مورد) (\d+)$/.exec(text)
  if (del) {
    const type: EntityType = del[1] === 'وكيل' ? 'agent' : 'supplier'
    if (!(await has(DB, group, senderJid, (type + '.delete') as GroupAdminPermission))) return '⛔ لا تملك صلاحية الحذف.'
    const id = parseId(del[2]); if (!id) return 'رقم السجل غير صحيح.'
    const table = type === 'agent' ? 'agents' : 'suppliers'
    const entity = await DB.prepare(`SELECT name FROM ${table} WHERE id=? AND customer_id=?`).bind(id, group.customer_id).first<{name:string}>()
    if (!entity) return 'لم يتم العثور على السجل داخل مكتبك.'
    await saveSession(DB, group, senderJid, 'delete', type, id, null)
    return `⚠️ تأكيد الحذف النهائي: ${labels[type]} «${entity.name}» ومعاملاته المرتبطة. أرسل «تأكيد الحذف» أو «إلغاء».`
  }
  return null
}
