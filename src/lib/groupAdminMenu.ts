import { getGroupAdminContext } from './groupAdminPermissions.ts'

const MAIN_MENU = [
  'مرحباً بك في نظام الإدارة الذكي.',
  '',
  'القائمة الرئيسية:',
  '1️⃣ الوكلاء',
  '2️⃣ الخدمات',
  '3️⃣ متابعة المعتمرين',
  '4️⃣ الموردون',
  '5️⃣ الإعدادات',
  '6️⃣ الموظفون (تحت التطوير)',
  '',
  'يرجى إرسال رقم القسم المطلوب.'
].join('\n')

const MENUS: Record<string, string> = {
  agents: [
    'إدارة الوكلاء:',
    '1️⃣ إضافة وكيل جديد',
    '2️⃣ عرض الوكلاء',
    '3️⃣ تعديل بيانات وكيل',
    '4️⃣ حذف وكيل',
    '5️⃣ ربط مجموعة وكيل',
    '6️⃣ تفعيل / إيقاف وكيل',
    '7️⃣ كشف حساب الوكيل',
    '8️⃣ متابعة معاملات الوكيل',
    '9️⃣ إدارة خدمات الوكيل',
    '0️⃣ رجوع للقائمة الرئيسية'
  ].join('\n'),
  services: [
    'إدارة الخدمات:',
    '1️⃣ فحص التأشيرة',
    '2️⃣ نسخ الاسم',
    '3️⃣ متابعة المعتمرين',
    '4️⃣ التقارير',
    '5️⃣ إدارة تفعيل وإيقاف الخدمات',
    '0️⃣ رجوع للقائمة الرئيسية'
  ].join('\n'),
  service_control: [
    'إدارة تفعيل وإيقاف الخدمات:',
    '1️⃣ تشغيل جميع الخدمات للوكلاء',
    '2️⃣ إيقاف جميع الخدمات للوكلاء',
    '3️⃣ إدارة خدمات وكيل محدد',
    '4️⃣ عرض حالة الخدمات',
    '0️⃣ رجوع للقائمة الرئيسية'
  ].join('\n'),
  pilgrims: [
    'متابعة المعتمرين:',
    '1️⃣ استقبال كشوف الموردين',
    '2️⃣ دمج كشوف المعتمرين',
    '3️⃣ عرض كشف المتابعة العام',
    '4️⃣ متابعة معتمري وكيل محدد',
    '5️⃣ عرض الحالات الحرجة',
    '6️⃣ إرسال تقارير الوكلاء',
    '7️⃣ إعدادات المتابعة والتنبيهات',
    '8️⃣ سجل الكشوف السابقة',
    '0️⃣ رجوع للقائمة الرئيسية'
  ].join('\n'),
  suppliers: [
    'إدارة الموردين:',
    '1️⃣ إضافة مورد جديد',
    '2️⃣ عرض الموردين',
    '3️⃣ تعديل بيانات مورد',
    '4️⃣ حذف مورد',
    '5️⃣ ربط مجموعة مورد',
    '6️⃣ تفعيل / إيقاف مورد',
    '7️⃣ كشف حساب المورد',
    '8️⃣ متابعة معاملات المورد',
    '9️⃣ إدارة خدمات المورد',
    '0️⃣ رجوع للقائمة الرئيسية'
  ].join('\n'),
  settings: [
    'الإعدادات:',
    '1️⃣ إعدادات الخدمات',
    '2️⃣ إعدادات متابعة المعتمرين',
    '3️⃣ إعدادات التنبيهات',
    '4️⃣ إعدادات التقارير',
    '5️⃣ إعدادات مجموعات واتساب',
    '6️⃣ إعدادات الصلاحيات',
    '7️⃣ إعدادات النظام العامة',
    '8️⃣ سجل العمليات والتغييرات',
    '0️⃣ رجوع للقائمة الرئيسية'
  ].join('\n')
}

const SECTION_BY_NUMBER: Record<string, string> = {
  '1': 'agents',
  '2': 'services',
  '3': 'pilgrims',
  '4': 'suppliers',
  '5': 'settings',
  '6': 'employees'
}

async function saveMenu(DB: D1Database, group: { customer_id: number; group_jid: string }, sender: string, menu: string) {
  await DB.prepare(
    `INSERT INTO whatsapp_group_admin_sessions
       (customer_id, group_jid, sender_jid, current_menu, expires_at, updated_at)
     VALUES (?, ?, ?, ?, datetime('now', '+30 minutes'), datetime('now'))
     ON CONFLICT(group_jid, sender_jid) DO UPDATE SET
       current_menu=excluded.current_menu,
       expires_at=excluded.expires_at,
       updated_at=datetime('now')`
  ).bind(group.customer_id, group.group_jid, sender, menu).run()
}

export async function handleGroupAdminMenuText(
  DB: D1Database,
  groupJid: string,
  senderJid: string,
  messageText: string
): Promise<string | null> {
  const group = await getGroupAdminContext(DB, groupJid)
  if (!group) return null

  const text = messageText.trim()
  const session = await DB.prepare(
    `SELECT current_menu FROM whatsapp_group_admin_sessions
     WHERE group_jid=? AND sender_jid=? AND expires_at > datetime('now')`
  ).bind(groupJid, senderJid).first<{ current_menu: string }>()

  if (['القائمة', 'القائمة الرئيسية', 'قائمة الإدارة', 'ابدأ'].includes(text)) {
    await saveMenu(DB, group, senderJid, 'main')
    return MAIN_MENU
  }

  // Non-numeric messages belong to the existing permission/CRUD handlers.
  // Never swallow legacy commands just because a menu session is active.
  if (!/^[0-9]$/.test(text)) return null
  const current = session?.current_menu || 'main'

  if (text === '0') {
    await saveMenu(DB, group, senderJid, 'main')
    return MAIN_MENU
  }

  if (current === 'main') {
    const section = SECTION_BY_NUMBER[text]
    if (!section) return null
    if (section === 'employees') {
      await saveMenu(DB, group, senderJid, 'main')
      return 'قسم الموظفين تحت التطوير حالياً.'
    }
    await saveMenu(DB, group, senderJid, section)
    return MENUS[section]
  }

  if (current === 'services' && text === '5') {
    await saveMenu(DB, group, senderJid, 'service_control')
    return MENUS.service_control
  }

  // Agent/supplier CRUD is still executed by the established CRUD handler.
  // Numeric choices below provide a safe guided entry point without duplicating
  // database writes or bypassing its permission checks.
  if (current === 'agents' || current === 'suppliers') {
    const type = current === 'agents' ? 'وكيل' : 'مورد'
    const section = current === 'agents' ? 'الوكلاء' : 'الموردون'
    const max = 9
    if (Number(text) > max) return '⚠️ الرقم غير موجود في هذه القائمة. اختر رقماً صحيحاً أو أرسل 0 للعودة للقائمة الرئيسية.'
    if (text === '1') return `لإضافة ${type} أرسل الأمر التالي بعد استبدال البيانات:\nإضافة ${type} الاسم | رقم الهاتف`
    if (text === '2') {
      if (senderJid !== group.activated_by_jid) return '⛔ عرض قوائم الوكلاء والموردين متاح للمدير الرئيسي فقط.'
      const table = current === 'agents' ? 'agents' : 'suppliers'
      const rows = await DB.prepare(`SELECT id, name, phone, is_active FROM ${table} WHERE customer_id=? ORDER BY name COLLATE NOCASE`)
        .bind(group.customer_id).all<{id:number;name:string;phone:string|null;is_active:number}>()
      if (!rows.results?.length) return `لا توجد سجلات ${type} حالياً. أرسل: إضافة ${type} الاسم | رقم الهاتف`
      return [`📋 قائمة ${section}:`, ...rows.results.map(r => `${r.id}. ${r.name} | ${r.phone || 'دون هاتف'} | ${r.is_active ? 'نشط' : 'معطل'}`)].join('\n')
    }
    if (text === '3') return `لتعديل البيانات أرسل:\nتعديل ${type} رقم_السجل الاسم | رقم الهاتف`
    if (text === '4') return '⚠️ الحذف قد يحذف المعاملات المرتبطة بالسجل. استخدم أمر الحذف النصي فقط بعد مراجعة التأثير: حذف ' + type + ' رقم_السجل'
    if (text === '6') return `للتفعيل أو الإيقاف أرسل:\nتفعيل ${type} رقم_السجل\nأو\nتعطيل ${type} رقم_السجل`
    if ((text === '5' || text === '7' || text === '8') && senderJid !== group.activated_by_jid) {
      return '⛔ عرض رموز الربط وتقارير الحسابات والمعاملات متاح للمدير الرئيسي فقط.'
    }
    if (text === '5') {
      const table = current === 'agents' ? 'agents' : 'suppliers'
      const rows = await DB.prepare(`SELECT id, name, activation_code, conversation_key FROM ${table} WHERE customer_id=? ORDER BY name COLLATE NOCASE`)
        .bind(group.customer_id).all<{id:number;name:string;activation_code:string|null;conversation_key:string|null}>()
      if (!rows.results?.length) return `لا توجد سجلات ${type} لربط مجموعاتها.`
      return [`🔗 رموز ربط مجموعات ${type}:`, ...(rows.results || []).map(row => `${row.id}. ${row.name} | الرمز: ${row.activation_code || 'غير متوفر'} | المجموعة: ${row.conversation_key || 'غير مربوطة'}`), '', 'لإتمام الربط: أرسل رمز التفعيل نفسه داخل مجموعة الوكيل أو المورد.'].join('\\n')
    }
    if (text === '7') {
      const column = current === 'agents' ? 'agent_id' : 'supplier_id'
      const table = current === 'agents' ? 'agents' : 'suppliers'
      const rows = await DB.prepare(
        `SELECT e.id, e.name, COUNT(t.id) AS total, SUM(CASE WHEN t.status='COMPLETED' THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN t.status='CANCELLED' THEN 1 ELSE 0 END) AS cancelled
         FROM ${table} e LEFT JOIN transactions t ON t.${column}=e.id AND t.customer_id=e.customer_id
         WHERE e.customer_id=? GROUP BY e.id, e.name ORDER BY e.name COLLATE NOCASE`
      ).bind(group.customer_id).all<{id:number;name:string;total:number;completed:number;cancelled:number}>()
      return [`📊 ملخص معاملات كل ${type}:`, ...(rows.results || []).map(row => `${row.id}. ${row.name}: إجمالي ${row.total} | مكتملة ${row.completed || 0} | ملغاة ${row.cancelled || 0}`), '', 'هذا كشف نشاط بالمعاملات وليس كشفاً مالياً؛ لا توجد مبالغ مالية معتمدة في هذا التقرير.'].join('\\n')
    }
    if (text === '8') {
      const column = current === 'agents' ? 'agent_id' : 'supplier_id'
      const table = current === 'agents' ? 'agents' : 'suppliers'
      const rows = await DB.prepare(
        `SELECT t.transaction_code, t.status, t.created_at, a.name AS agent_name, s.name AS supplier_name
         FROM transactions t LEFT JOIN agents a ON a.id=t.agent_id LEFT JOIN suppliers s ON s.id=t.supplier_id
         JOIN ${table} e ON e.id=t.${column} AND e.customer_id=t.customer_id
         WHERE t.customer_id=? ORDER BY t.created_at DESC LIMIT 20`
      ).bind(group.customer_id).all<{transaction_code:string;status:string;created_at:string;agent_name:string|null;supplier_name:string|null}>()
      if (!rows.results?.length) return `لا توجد معاملات مسجلة لهذا ${type} حتى الآن.`
      return [`📋 آخر معاملات ${type} (حتى 20):`, ...(rows.results || []).map(row => `${row.transaction_code} | ${row.status} | ${row.created_at} | الوكيل: ${row.agent_name || '—'} | المورد: ${row.supplier_name || '—'}`)].join('\\n')
    }
    if (text === '9') return 'إدارة الخدمات لكل وكيل/مورد غير متاحة حالياً؛ النظام الحالي لا يحتوي إعدادات مستقلة للخدمات على مستوى السجل. لم يتم تغيير أي خدمة.'
  }

  if (MENUS[current]) {
    const max = current === 'service_control' ? 4
      : current === 'pilgrims' ? 8
      : current === 'settings' ? 8
      : current === 'services' ? 5 : 0
    if (Number(text) > max) return '⚠️ الرقم غير موجود في هذه القائمة. اختر رقماً صحيحاً أو أرسل 0 للعودة للقائمة الرئيسية.'
    return 'هذا الخيار لم يُربط بالتنفيذ بعد. اختر رقماً من القائمة الحالية أو أرسل 0 للعودة للقائمة الرئيسية.'
  }

  await saveMenu(DB, group, senderJid, 'main')
  return MAIN_MENU
}
