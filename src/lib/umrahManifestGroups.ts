import { getGroupAdminContext } from './groupAdminPermissions'
import { classifyUmrahDays, normalizeUmrahName } from './umrahManifestUtils'

type ManifestTokenRow = { id: number; customer_id: number; group_name: string; expires_at: string }
type ExtractedEntry = { name: string; days: number; confidence?: number }

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token.trim().toUpperCase()))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

function makeToken(): string {
  const raw = crypto.randomUUID().replace(/-/g, '').toUpperCase()
  return `UMR-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`
}

export async function handleUmrahManifestAdminCommand(DB: D1Database, groupJid: string, senderJid: string, messageText: string): Promise<string | null> {
  const match = /^ولد كشف عمرة\s+(.+)$/u.exec(messageText.trim())
  const approve = /^اعتماد كشف عمرة\s+(\d+)$/u.exec(messageText.trim())
  const reject = /^رفض كشف عمرة\s+(\d+)$/u.exec(messageText.trim())
  const report = /^كشف متابعة العمرة$/u.test(messageText.trim())
  const confirmConflict = /^اعتماد تحديث تشابه\s+(\d+)$/u.exec(messageText.trim())
  const rejectConflict = /^رفض تشابه الاسم\s+(\d+)$/u.exec(messageText.trim())
  if (!match && !approve && !reject && !report && !confirmConflict && !rejectConflict) return null
  const group = await getGroupAdminContext(DB, groupJid)
  if (!group) return null
  if (senderJid !== group.activated_by_jid) return '⛔ هذا الأمر متاح للمدير الرئيسي فقط.'

  if (report) {
    const rows = await DB.prepare(
      'SELECT display_name, days_remaining, classification, source_group_name FROM umrah_manifest_pilgrims WHERE customer_id=? ORDER BY days_remaining DESC, display_name COLLATE NOCASE ASC LIMIT 100'
    ).bind(group.customer_id).all<{display_name:string;days_remaining:number;classification:string;source_group_name:string}>()
    if (!rows.results?.length) return 'لا توجد أسماء معتمدة في كشف متابعة العمرة حتى الآن.'
    const labels: Record<string,string> = {normal:'متابعة عادية',danger:'خطر',critical:'خطر شديد',emergency:'طوارئ'}
    const lines = rows.results.map((row,i)=>`${i+1}. ${row.display_name} — ${row.days_remaining} يوم — ${labels[row.classification] || row.classification}`)
    return `📋 كشف متابعة العمرة (أعلى الأيام أولاً)\nعدد الأسماء المعروضة: ${rows.results.length}\n\n${lines.join('\n')}`
  }

  if (confirmConflict || rejectConflict) {
    const conflictId = Number((confirmConflict || rejectConflict)![1])
    const conflict = await DB.prepare(
      "SELECT * FROM umrah_manifest_name_conflicts WHERE id=? AND customer_id=? AND status='pending'"
    ).bind(conflictId, group.customer_id).first<any>()
    if (!conflict) return '⚠️ طلب التشابه غير موجود أو تمت مراجعته مسبقاً.'
    if (rejectConflict) {
      await DB.prepare("UPDATE umrah_manifest_name_conflicts SET status='rejected', reviewed_at=datetime('now') WHERE id=? AND status='pending'").bind(conflictId).run()
      return `تم رفض تحديث الاسم المتشابه رقم ${conflictId}، وبقي السجل الحالي دون تغيير.`
    }
    await DB.batch([
      DB.prepare("UPDATE umrah_manifest_pilgrims SET display_name=?, days_remaining=?, classification=?, last_seen_batch_id=?, last_updated_at=datetime('now'), updated_at=datetime('now') WHERE id=? AND customer_id=?")
        .bind(conflict.display_name, conflict.days_remaining, classifyUmrahDays(conflict.days_remaining), conflict.batch_id, conflict.existing_pilgrim_id, group.customer_id),
      DB.prepare("INSERT INTO umrah_manifest_pilgrim_history (customer_id,pilgrim_id,batch_id,previous_days_remaining,new_days_remaining,action) SELECT customer_id,id,?,days_remaining,?,'confirmed_update' FROM umrah_manifest_pilgrims WHERE id=? AND customer_id=?")
        .bind(conflict.batch_id, conflict.days_remaining, conflict.existing_pilgrim_id, group.customer_id),
      DB.prepare("UPDATE umrah_manifest_name_conflicts SET status='updated', reviewed_at=datetime('now') WHERE id=? AND status='pending'").bind(conflictId)
    ])
    return `✅ تم تأكيد تحديث السجل المرتبط بطلب التشابه رقم ${conflictId}. تم حفظ التغيير في سجل التاريخ.`
  }

  if (approve || reject) {
    const batchId = Number((approve || reject)![1])
    const batch = await DB.prepare(
      "SELECT * FROM umrah_manifest_import_batches WHERE id = ? AND customer_id = ? AND status = 'pending_review'"
    ).bind(batchId, group.customer_id).first<any>()
    if (!batch) return '⚠️ الكشف غير موجود أو تمت مراجعته مسبقاً.'
    if (reject) {
      await DB.prepare("UPDATE umrah_manifest_import_batches SET status='rejected', reviewed_at=datetime('now') WHERE id=? AND status='pending_review'").bind(batchId).run()
      return `تم رفض الكشف رقم ${batchId}، ولم تُغيّر بيانات المتابعة.`
    }
    const sourceGroup = await DB.prepare('SELECT group_name FROM umrah_manifest_groups WHERE group_jid=? AND customer_id=?').bind(batch.group_jid, group.customer_id).first<{group_name:string}>()
    if (!sourceGroup) return '⚠️ مجموعة مصدر الكشف لم تعد معتمدة. لم يتم تطبيق التحديث.'
    const entries = JSON.parse(batch.entries_json) as ExtractedEntry[]
    const seenNames = new Set<string>()
    for (const entry of entries) {
      const normalized = normalizeUmrahName(entry.name)
      if (seenNames.has(normalized)) {
        return '⚠️ يحتوي الكشف على أسماء متكررة بعد توحيد الكتابة. لم يتم اعتماد أي صف لتجنب دمج معتمرين مختلفين. يرجى تصحيح الكشف وإرساله من جديد.'
      }
      seenNames.add(normalized)
    }
    const statements: D1PreparedStatement[] = []
    let insertedCount = 0
    let conflictCount = 0
    for (const entry of entries) {
      const normalized = normalizeUmrahName(entry.name)
      const existing = await DB.prepare(
        'SELECT id FROM umrah_manifest_pilgrims WHERE customer_id=? AND source_group_jid=? AND normalized_name=?'
      ).bind(batch.customer_id, batch.group_jid, normalized).first<{id:number}>()
      if (existing) {
        conflictCount++
        statements.push(DB.prepare(
          "INSERT INTO umrah_manifest_name_conflicts (customer_id,batch_id,source_group_jid,display_name,normalized_name,days_remaining,existing_pilgrim_id) VALUES (?,?,?,?,?,?,?)"
        ).bind(batch.customer_id, batchId, batch.group_jid, entry.name, normalized, entry.days, existing.id))
        continue
      }
      insertedCount++
      statements.push(DB.prepare(
        `INSERT INTO umrah_manifest_pilgrims
          (customer_id, source_group_jid, source_group_name, display_name, normalized_name, days_remaining, classification, last_seen_batch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(batch.customer_id, batch.group_jid, sourceGroup.group_name, entry.name,
        normalized, entry.days, classifyUmrahDays(entry.days), batchId))
      statements.push(DB.prepare(
        "INSERT INTO umrah_manifest_pilgrim_history (customer_id,pilgrim_id,batch_id,previous_days_remaining,new_days_remaining,action) SELECT customer_id,id,?,NULL,?,'created' FROM umrah_manifest_pilgrims WHERE customer_id=? AND source_group_jid=? AND normalized_name=?"
      ).bind(batchId, entry.days, batch.customer_id, batch.group_jid, normalized))
    }
    statements.push(DB.prepare(
      "UPDATE umrah_manifest_import_batches SET status='approved', reviewed_at=datetime('now') WHERE id=? AND status='pending_review'"
    ).bind(batchId))
    await DB.batch(statements)
    const conflicts = conflictCount ? await DB.prepare("SELECT id, display_name, days_remaining FROM umrah_manifest_name_conflicts WHERE batch_id=? AND customer_id=? AND status='pending' ORDER BY id").bind(batchId, group.customer_id).all<{id:number;display_name:string;days_remaining:number}>() : {results:[]}
    const conflictLines = (conflicts.results || []).map(item => `#${item.id}: ${item.display_name} — ${item.days_remaining} يوم`)
    return `✅ تم اعتماد الكشف رقم ${batchId}. أضيف ${insertedCount} اسمًا جديدًا، وظهر ${conflictCount} تشابه اسم يحتاج قرار المدير. لم يتم دمج الأسماء المتشابهة تلقائيًا ولم تُحذف أسماء غائبة عن الكشف.${conflictLines.length ? '\n\nحالات التشابه:\n' + conflictLines.join('\n') + '\nاستخدم: اعتماد تحديث تشابه <رقم> أو رفض تشابه الاسم <رقم>.' : ''}`
  }

  const groupName = match![1].trim().replace(/\s+/g, ' ')
  if (groupName.length < 2 || groupName.length > 80) return '⚠️ اسم المجموعة يجب أن يكون بين حرفين و80 حرفاً.'
  const token = makeToken()
  await DB.prepare(
    `INSERT INTO umrah_manifest_group_tokens (customer_id, admin_group_jid, created_by_jid, group_name, token_hash, expires_at)
     VALUES (?, ?, ?, ?, ?, datetime('now', '+24 hours'))`
  ).bind(group.customer_id, groupJid, senderJid, groupName, await hashToken(token)).run()
  return ['✅ تم إنشاء رمز اعتماد مجموعة كشوف العمرة.', `اسم المجموعة: ${groupName}`, `رمز الاعتماد: ${token}`, 'أرسل الرمز وحده داخل المجموعة المراد اعتمادها.', 'الصلاحية 24 ساعة ويُستخدم مرة واحدة.'].join('\n')
}

export async function handleUmrahManifestGroupActivation(DB: D1Database, groupJid: string, messageText: string): Promise<string | null> {
  const token = messageText.trim().toUpperCase()
  if (!/^UMR-[A-F0-9]{4}(?:-[A-F0-9]{4}){3}$/.test(token)) return null
  const row = await DB.prepare(
    "SELECT id, customer_id, group_name, expires_at FROM umrah_manifest_group_tokens WHERE token_hash=? AND consumed_at IS NULL AND expires_at>datetime('now') LIMIT 1"
  ).bind(await hashToken(token)).first<ManifestTokenRow>()
  if (!row) return '⚠️ رمز الاعتماد غير صحيح أو منتهي أو مستخدم.'
  const conflict = await DB.prepare(
    `SELECT 1 AS found FROM whatsapp_groups WHERE group_jid=?
     UNION ALL SELECT 1 AS found FROM umrah_manifest_groups WHERE group_jid=? LIMIT 1`
  ).bind(groupJid, groupJid).first()
  if (conflict) return '⛔ هذه المجموعة مرتبطة مسبقاً بدور آخر أو معتمدة لكشوف العمرة.'
  const claimed = await DB.prepare(
    "UPDATE umrah_manifest_group_tokens SET consumed_at=datetime('now'), consumed_group_jid=? WHERE id=? AND consumed_at IS NULL AND expires_at>datetime('now')"
  ).bind(groupJid, row.id).run()
  if (!claimed.meta.changes) return '⚠️ الرمز مستخدم أو منتهي.'
  try {
    await DB.prepare(
      "INSERT INTO umrah_manifest_groups (customer_id, group_jid, group_name, token_id, approved_by_jid) VALUES (?, ?, ?, ?, 'activation-token')"
    ).bind(row.customer_id, groupJid, row.group_name, row.id).run()
  } catch (error) {
    await DB.prepare("UPDATE umrah_manifest_group_tokens SET consumed_at=NULL, consumed_group_jid=NULL WHERE id=? AND consumed_group_jid=?").bind(row.id, groupJid).run().catch(() => {})
    throw error
  }
  return `✅ تم اعتماد مجموعة كشوف العمرة: ${row.group_name}. أرسل الكشوف هنا فقط.`
}

function normalizeName(name: string): string {
  return name.normalize('NFKC').replace(/[\u064B-\u065F\u0670ـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim().toLowerCase()
}

function classifyDays(days: number): string {
  if (days >= 90) return 'emergency'
  if (days >= 87) return 'critical'
  if (days >= 80) return 'danger'
  return 'normal'
}

export async function importUmrahManifest(
  DB: D1Database, apiKey: string, groupJid: string, mediaBase64: string, mimeType: string, filename: string
): Promise<string> {
  if (!mediaBase64 || mediaBase64.length > 18_000_000) return '⚠️ الملف فارغ أو أكبر من الحد المسموح (نحو 13 ميغابايت).'
  const group = await DB.prepare(
    'SELECT customer_id, group_name FROM umrah_manifest_groups WHERE group_jid=? AND is_active=1'
  ).bind(groupJid).first<{customer_id:number;group_name:string}>()
  if (!group) return ''
  if (!apiKey) return '⚠️ خدمة قراءة الكشوف غير مهيأة حالياً.'
  if (!['application/pdf','image/jpeg','image/png','image/webp'].includes(mimeType)) {
    return '⚠️ الصيغ المدعومة حالياً: PDF وصور JPG وPNG وWEBP. دعم Excel سيضاف بعد تجهيز قارئ XLSX واختباره.'
  }

  const prompt = `اقرأ كشف متابعة معتمرين. استخرج فقط صفوف الأشخاص التي تحتوي اسماً وعدداً واضحاً للأيام. أعد JSON فقط بهذا الشكل: {"entries":[{"name":"الاسم كما هو مكتوب","days":85,"confidence":0.95}]}. لا تخمّن ولا تستنتج الأيام. تجاهل العناوين والمجاميع والصفوف غير المكتملة. days عدد صحيح غير سالب. لا تضف حقولاً أخرى.`
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent?key=${apiKey}`, {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({contents:[{parts:[{text:prompt},{inline_data:{mime_type:mimeType,data:mediaBase64}}]}],generationConfig:{temperature:0,response_mime_type:'application/json'}})
  })
  if (!response.ok) throw new Error(`Gemini manifest extraction failed (${response.status})`)
  const payload = await response.json<any>()
  const raw = payload?.candidates?.[0]?.content?.parts?.[0]?.text
  if (!raw) return '⚠️ لم أتمكن من قراءة الكشف. أرسل نسخة أوضح.'
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    return '⚠️ تعذرت قراءة نتيجة الاستخراج بشكل منظم. لم يتم حفظ أي تغيير؛ أرسل نسخة أوضح.'
  }
  const entries = (Array.isArray(parsed.entries) ? parsed.entries : []).filter((item:any) =>
    typeof item?.name === 'string' && item.name.trim().length >= 3 &&
    Number.isInteger(Number(item.days)) && Number(item.days) >= 0 &&
    Number(item.confidence ?? 0.8) >= 0.75
  ).map((item:any) => ({name:item.name.trim(),days:Number(item.days),confidence:Number(item.confidence ?? 0.8)}))
  if (!entries.length) return '⚠️ لم أستخرج أسماء وأياماً واضحة. لم يتم حفظ أي تغيير.'
  const insert = await DB.prepare(
    "INSERT INTO umrah_manifest_import_batches (customer_id, group_jid, source_filename, status, entries_json, entry_count) VALUES (?, ?, ?, 'pending_review', ?, ?)"
  ).bind(group.customer_id, groupJid, filename.slice(0,180), JSON.stringify(entries), entries.length).run()
  const preview = entries.slice(0,12).map((entry,i)=>`${i+1}. ${entry.name} — ${entry.days} يوم`).join('\n')
  return `📋 تمت قراءة الكشف وحفظ معاينة للمراجعة.\nرقم الكشف: ${insert.meta.last_row_id}\nعدد الأسماء: ${entries.length}\n\n${preview}${entries.length>12?'\n...':''}\n\nلم تُحدّث البيانات بعد. يراجع المدير الكشف من المجموعة الإدارية بالأمر: اعتماد كشف عمرة ${insert.meta.last_row_id}`
}
