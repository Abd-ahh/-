import { getGroupAdminContext } from './groupAdminPermissions'

type ManifestTokenRow = {
  id: number
  customer_id: number
  group_name: string
  expires_at: string
}

async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token.trim().toUpperCase())
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

function makeToken(): string {
  const raw = crypto.randomUUID().replace(/-/g, '').toUpperCase()
  return `UMR-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`
}

/** Runs only inside the already-authorized office administration group. */
export async function handleUmrahManifestAdminCommand(
  DB: D1Database, groupJid: string, senderJid: string, messageText: string
): Promise<string | null> {
  const match = /^ولد كشف عمرة\\s+(.+)$/u.exec(messageText.trim())
  if (!match) return null

  const group = await getGroupAdminContext(DB, groupJid)
  if (!group) return null
  if (senderJid !== group.activated_by_jid) return '⛔ إنشاء رموز مجموعات كشوف العمرة متاح للمدير الرئيسي فقط.'

  const groupName = match[1].trim().replace(/\\s+/g, ' ')
  if (groupName.length < 2 || groupName.length > 80) {
    return '⚠️ اسم المجموعة يجب أن يكون بين حرفين و80 حرفاً.'
  }

  const token = makeToken()
  const tokenHash = await hashToken(token)
  await DB.prepare(
    `INSERT INTO umrah_manifest_group_tokens
      (customer_id, admin_group_jid, created_by_jid, group_name, token_hash, expires_at)
     VALUES (?, ?, ?, ?, ?, datetime('now', '+24 hours'))`
  ).bind(group.customer_id, groupJid, senderJid, groupName, tokenHash).run()

  return [
    '✅ تم إنشاء رمز اعتماد مجموعة كشوف العمرة.',
    `اسم المجموعة: ${groupName}`,
    `رمز الاعتماد: ${token}`,
    'أرسل الرمز وحده داخل مجموعة واتساب المراد اعتمادها.',
    'صلاحية الرمز: 24 ساعة، ويُستخدم مرة واحدة فقط.'
  ].join('\\n')
}

/** Redeems a token only from the target WhatsApp group, never from the admin group. */
export async function handleUmrahManifestGroupActivation(
  DB: D1Database, groupJid: string, messageText: string
): Promise<string | null> {
  const token = messageText.trim().toUpperCase()
  if (!/^UMR-[A-F0-9]{4}(?:-[A-F0-9]{4}){3}$/.test(token)) return null

  const tokenHash = await hashToken(token)
  const row = await DB.prepare(
    `SELECT id, customer_id, group_name, expires_at
       FROM umrah_manifest_group_tokens
      WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > datetime('now')
      LIMIT 1`
  ).bind(tokenHash).first<ManifestTokenRow>()

  if (!row) return '⚠️ رمز اعتماد كشف العمرة غير صحيح أو منتهي أو سبق استخدامه.'

  const conflict = await DB.prepare(
    `SELECT 1 AS found FROM whatsapp_groups WHERE group_jid = ?
     UNION ALL
     SELECT 1 AS found FROM umrah_manifest_groups WHERE group_jid = ?
     LIMIT 1`
  ).bind(groupJid, groupJid).first<{found:number}>()
  if (conflict) return '⛔ هذه المجموعة مرتبطة مسبقاً بدور آخر أو معتمدة لكشوف العمرة.'

  const claimed = await DB.prepare(
    `UPDATE umrah_manifest_group_tokens
        SET consumed_at = datetime('now'), consumed_group_jid = ?
      WHERE id = ? AND consumed_at IS NULL AND expires_at > datetime('now')`
  ).bind(groupJid, row.id).run()
  if (!claimed.meta.changes) return '⚠️ سبق استخدام هذا الرمز أو انتهت صلاحيته.'

  try {
    await DB.prepare(
      `INSERT INTO umrah_manifest_groups
        (customer_id, group_jid, group_name, token_id, approved_by_jid)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(row.customer_id, groupJid, row.group_name, row.id, 'activation-token').run()
  } catch (error) {
    await DB.prepare(
      `UPDATE umrah_manifest_group_tokens
          SET consumed_at = NULL, consumed_group_jid = NULL
        WHERE id = ? AND consumed_group_jid = ?`
    ).bind(row.id, groupJid).run().catch(() => {})
    const already = await DB.prepare(
      'SELECT 1 AS found FROM umrah_manifest_groups WHERE group_jid = ?'
    ).bind(groupJid).first()
    if (already) return '⛔ هذه المجموعة معتمدة مسبقاً.'
    throw error
  }

  return `✅ تم اعتماد مجموعة كشوف العمرة بنجاح.\\nالاسم: ${row.group_name}\\nأصبحت هذه المجموعة مخصصة لاستقبال كشوف العمرة فقط.`
}
