import {
  getGroupAdminContext,
  grantGroupAdminPermission,
  revokeGroupAdminPermission,
  type GroupAdminPermission
} from './groupAdminPermissions'

const PERMISSIONS: Array<{ key: GroupAdminPermission; label: string }> = [
  { key: 'agent.add', label: 'إضافة وكيل' },
  { key: 'agent.update', label: 'تعديل بيانات وكيل' },
  { key: 'agent.toggle', label: 'تفعيل/تعطيل وكيل' },
  { key: 'agent.delete', label: 'حذف وكيل' },
  { key: 'supplier.add', label: 'إضافة مورد' },
  { key: 'supplier.update', label: 'تعديل بيانات مورد' },
  { key: 'supplier.toggle', label: 'تفعيل/تعطيل مورد' },
  { key: 'supplier.delete', label: 'حذف مورد' }
]

function permissionHelp() {
  return [
    '🔐 *إدارة صلاحيات المجموعة الإدارية*',
    'المدير الرئيسي وحده يستطيع منح الصلاحيات أو سحبها.',
    '',
    ...PERMISSIONS.map((p, i) => `${i + 1}. ${p.label} — ${p.key}`),
    '',
    'لمنح صلاحية أرسل:',
    'منح صلاحية <رقم واتساب> <رمز الصلاحية>',
    'مثال: منح صلاحية 9677XXXXXXX agent.add',
    '',
    'لسحبها أرسل:',
    'سحب صلاحية <رقم واتساب> <رمز الصلاحية>',
    '',
    'لعرض الصلاحيات الحالية أرسل: عرض الصلاحيات'
  ].join('\\n')
}

function normalizeTargetJid(raw: string): string {
  const value = raw.trim().replace(/^\\+/, '')
  if (!/^\\d{7,15}$/.test(value)) throw new Error('اكتب رقم واتساب دولياً بالأرقام فقط، دون علامة +')
  return `${value}@s.whatsapp.net`
}

export async function handleGroupAdminPermissionText(
  DB: D1Database,
  groupJid: string,
  senderJid: string,
  messageText: string,
  groupParticipantJids: string[] = []
): Promise<string | null> {
  const text = messageText.trim()
  if (!/^(صلاحيات|عرض الصلاحيات|منح صلاحية\\s|سحب صلاحية\\s)/.test(text)) return null

  const group = await getGroupAdminContext(DB, groupJid)
  if (!group) return null

  if (text === 'صلاحيات') {
    if (senderJid !== group.activated_by_jid) {
      return '⛔ إدارة الصلاحيات متاحة للمدير الرئيسي فقط.'
    }
    return permissionHelp()
  }

  if (text === 'عرض الصلاحيات') {
    if (senderJid !== group.activated_by_jid) {
      return '⛔ عرض قائمة الصلاحيات متاح للمدير الرئيسي فقط.'
    }
    const rows = await DB.prepare(
      `SELECT phone_jid, permission_key FROM whatsapp_group_admin_permissions
       WHERE customer_id = ? AND group_jid = ? ORDER BY phone_jid, permission_key`
    ).bind(group.customer_id, group.group_jid).all<{ phone_jid: string; permission_key: string }>()
    if (!rows.results?.length) return 'لا توجد صلاحيات مفوضة حالياً. المدير الرئيسي وحده يملك جميع الصلاحيات.'
    const grouped = new Map<string, string[]>()
    for (const row of rows.results) {
      const list = grouped.get(row.phone_jid) || []
      list.push(row.permission_key)
      grouped.set(row.phone_jid, list)
    }
    return ['🔐 *الصلاحيات المفوضة*', ...Array.from(grouped, ([jid, keys]) => `• ${jid.replace('@s.whatsapp.net', '')}: ${keys.join('، ')}`)].join('\\n')
  }

  if (senderJid !== group.activated_by_jid) {
    return '⛔ لا يحق للمفوضين منح الصلاحيات أو سحبها. هذه المهمة للمدير الرئيسي فقط.'
  }

  const match = /^(منح|سحب) صلاحية\\s+(\\+?\\d{7,15})\\s+([a-z]+\\.(?:add|update|toggle|delete))$/.exec(text)
  if (!match) return '⚠️ الصيغة غير صحيحة. أرسل «صلاحيات» لعرض التعليمات.'
  const [, action, rawPhone, rawPermission] = match
  if (!PERMISSIONS.some(p => p.key === rawPermission)) return '⚠️ رمز الصلاحية غير معروف. أرسل «صلاحيات» لعرض الرموز الصحيحة.'

  try {
    const targetJid = normalizeTargetJid(rawPhone)
    const normalizedMembers = groupParticipantJids.map(jid => jid.replace(/:\\d+@/, '@'))
    if (!normalizedMembers.includes(targetJid)) {
      return '⛔ لا يمكن تفويض رقم غير موجود حالياً في المجموعة الإدارية. تأكد من عضويته ثم أعد المحاولة.'
    }
    if (action === 'منح') {
      await grantGroupAdminPermission(DB, group, senderJid, targetJid, rawPermission as GroupAdminPermission)
      return `✅ تم منح ${rawPhone} صلاحية: ${rawPermission}\\nلا تمنحه هذه الصلاحية أي صلاحيات أخرى.`
    }
    await revokeGroupAdminPermission(DB, group, senderJid, targetJid, rawPermission as GroupAdminPermission)
    return `✅ تم سحب صلاحية ${rawPermission} من الرقم ${rawPhone}.`
  } catch (error: any) {
    return `⚠️ تعذر تنفيذ العملية: ${error?.message || 'خطأ غير معروف'}`
  }
}
