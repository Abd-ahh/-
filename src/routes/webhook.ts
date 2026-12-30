import { Hono } from 'hono'
import type { AppEnv } from '../lib/types'
import type { WhatsAppWebhookBody } from '../lib/whatsapp'
import { downloadMedia, sendTextMessage, sendDocumentMessage, uploadMedia, markMessageRead } from '../lib/whatsapp'
import { extractPassportData } from '../lib/gemini'
import { extractOfficeActivationCode, matchOfficeByName, matchByCustomCommand } from '../lib/office'
import { buildConversationKey, parseCommand, parseCustomPhraseList } from '../lib/commands'
import { handleTextCommand } from '../lib/commandHandlers'
import { appendToCumulativeList, buildCumulativeListMessage, parseCumulativeFields } from '../lib/cumulative'
import { getSetting, UNACTIVATED_WELCOME_KEY } from '../lib/settings'
import { deliverToConversation } from '../lib/deliver'
import { runExtractionBatch } from '../lib/extractionBatch'
import { buildResultMessage } from '../lib/passportMessage'
import { runDueMessageLists, applyMessageListAck } from '../lib/messageLists'
import { logConversationMessage, runDueKnowledgeBaseAnalysis, runKnowledgeBaseAnalysis, purgeOldConversationMessages } from '../lib/knowledgeBase'
import { handleAgentGroupImage, handleAgentGroupText, handleSupplierGroupImage, handleSupplierGroupText, handleAgentGroupDocument, handleAgentGroupSticker } from '../lib/smartEmployee'
import { runDueFollowUpTasks } from '../lib/followUp'
import { checkDuplicatePassportInOperations, checkDuplicateDocumentInTransactionPeople, buildDuplicateWarning } from '../lib/duplicateCheck'
import { transitionTransaction } from '../lib/transactions'
import { handleGroupAdminPermissionText } from '../lib/groupAdminWhatsApp'
import { handleGroupAdminCrudText } from '../lib/groupAdminCrud'
import { handleGroupAdminMenuText } from '../lib/groupAdminMenu'
import { handleUmrahManifestAdminCommand, handleUmrahManifestGroupActivation, importUmrahManifest } from '../lib/umrahManifestGroups'

const SHARED_SESSION_DAYS = 30

// Hardcoded fallback used only if the admin has never set a global welcome
// message (settings.unactivated_welcome_message). The admin dashboard lets
// this be fully customized (e.g. "for activation contact ...").
const DEFAULT_WELCOME_MESSAGE = '👋 أهلاً وسهلاً! لتفعيل الخدمة يرجى التواصل مع إدارة المنصة.'

// Umrah visa auto-check timing (feature 4): first check 5 minutes after the
// passport photo is received, then retry every 5 minutes until found.
// History:
//  - 2026-08-23: unified to 30min/30min (was 180min initial / 20min retry)
//    specifically to reduce load on the official MOFA government website.
//  - 2026-08-24: lowered to 5min/5min by explicit user decision, prioritizing
//    near-instant visa delivery over further reducing MOFA request frequency
//    (accepted tradeoff: ~12 checks/hour per pending passport instead of ~2).
const VISA_CHECK_INITIAL_DELAY_MIN = 5
const VISA_CHECK_RETRY_INTERVAL_MIN = 5

// PROGRESSIVE BACKOFF (added 2026-10-05, capacity/cost fix at scale).
// Problem: a flat 5-minute retry forever means EVERY pending passport costs
// ~12 MOFA-site hits + Gemini captcha calls per hour for as long as it
// stays unissued — for a handful of offices this is fine, but the platform
// is meant to scale to many offices/thousands of passports, where a flat
// 5-min interval multiplies directly into an unsustainable request volume
// against (a) the shared Gemini quota and (b) the external MOFA government
// website, which WILL rate-limit/block the source IP if hit too
// aggressively — a risk that threatens the check for every office at once,
// not just one stuck passport (confirmed real-world precedent: 2026-10-05
// Gemini-quota exhaustion incident).
//
// Fix: keep the fast 5-minute cadence ONLY for the first stretch after a
// passport is received (when a visa is most likely to appear and
// near-instant delivery matters most), then progressively widen the gap
// the longer a passport stays unissued (most likely waiting on a slower
// government-side process, where hammering every 5 minutes has no
// marginal benefit). check_count already increments by 1 on every poll
// (see /visa-checks/pending), so it directly tracks how many attempts a
// given passport has had.
//   attempts 1-6   (~0-30 min since first check):  5-minute interval  (unchanged behavior)
//   attempts 7-18  (~30min-2h):                    15-minute interval
//   attempts 19-42 (~2h-10h):                       30-minute interval
//   attempts 43+   (10h+):                          60-minute interval
// This cuts steady-state request volume for a long-stuck passport by up to
// 12x (from ~12/hour down to ~1/hour) while keeping the original near-
// instant responsiveness in the critical first half hour.
function resolveVisaRetryMinutes(checkCount: number): number {
  if (checkCount <= 6) return 5
  if (checkCount <= 18) return 15
  if (checkCount <= 42) return 30
  return 60
}

// Backoff used ONLY when the VPS checker's own circuit breaker reports a
// Gemini-quota exhaustion (see checker.js tripQuotaBreaker + the
// "[quota]" error-tag handling below) — NOT the normal per-passport retry
// interval above. Added 2026-10-05 after confirming the shared Gemini daily
// free-tier quota (500 req/day, also used by real passport extraction) was
// being exhausted by stuck visa checks retrying every 5 minutes with no
// backoff, which in turn caused real passport-extraction operations to
// fail with 429 on production the same day. 60 minutes roughly matches the
// VPS-side breaker's own cooldown window.
const VISA_CHECK_QUOTA_BACKOFF_MIN = 60

// Riyadh-local (UTC+3, no DST) 'YYYY-MM-DD' date key, used to stamp
// `umrah_visa_checks.extraction_date` with the day the passport photo was
// received (see migration 0017) — same fixed-offset approach already used
// in messageLists.ts / duplicateCheck.ts.
const RIYADH_OFFSET_MIN = 3 * 60
function riyadhDateKeyNow(): string {
  const shifted = new Date(Date.now() + RIYADH_OFFSET_MIN * 60 * 1000)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

// Parses the MOFA-scraped "صالحة اعتبارا من" value, observed as 'DD/MM/YYYY'
// (see README examples e.g. "24/08/2026"), into a comparable 'YYYY-MM-DD'
// string. Returns null if the format is unrecognized so callers can safely
// skip the stale-date check rather than wrongly rejecting a valid visa.
function parseMofaDateToKey(value: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim())
  if (!m) return null
  const [, dd, mm, yyyy] = m
  return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`
}

// Feature 6 (Auto-Extract toggle, migration 0009): safety cap on how many
// queued images a single "استخراج" command processes in one call, to keep
// the request within a reasonable execution time. Any remainder stays
// queued and the summary message tells the user to send "استخراج" again.
const MAX_EXTRACTION_BATCH_SIZE = 15

const webhook = new Hono<AppEnv>()

// ---------------------- Webhook verification (GET) ----------------------
// Meta calls this once when you configure the webhook URL in the App dashboard.
webhook.get('/whatsapp', (c) => {
  const mode = c.req.query('hub.mode')
  const token = c.req.query('hub.verify_token')
  const challenge = c.req.query('hub.challenge')

  const expectedToken = c.env.WHATSAPP_VERIFY_TOKEN || 'change-me-verify-token'

  if (mode === 'subscribe' && token === expectedToken) {
    return c.text(challenge || '', 200)
  }
  return c.text('Verification failed', 403)
})

// ---------------------- Incoming messages (POST) ----------------------
webhook.post('/whatsapp', async (c) => {
  const { DB, PASSPORTS_BUCKET, GEMINI_API_KEY, WHATSAPP_API_VERSION } = c.env

  let body: WhatsAppWebhookBody
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: true })
  }

  // Always respond 200 quickly to Meta; process best-effort.
  if (body.object !== 'whatsapp_business_account') {
    return c.json({ ok: true })
  }

  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value
      if (!value?.messages || value.messages.length === 0) continue

      const phoneNumberId = value.metadata.phone_number_id

      // Find the connected number + owning customer + active subscription
      const numberRow = await DB.prepare('SELECT * FROM whatsapp_numbers WHERE phone_number_id = ?').bind(phoneNumberId).first<any>()

      for (const msg of value.messages) {
        await handleIncomingMessage({
          DB,
          PASSPORTS_BUCKET,
          GEMINI_API_KEY,
          WHATSAPP_API_VERSION,
          numberRow,
          phoneNumberId,
          msg
        }).catch((err) => {
          console.error('Error handling message', err)
        })
      }
    }
  }

  return c.json({ ok: true })
})

async function handleIncomingMessage(params: {
  DB: D1Database
  PASSPORTS_BUCKET?: R2Bucket
  GEMINI_API_KEY?: string
  WHATSAPP_API_VERSION?: string
  numberRow: any
  phoneNumberId: string
  msg: any
}) {
  const { DB, PASSPORTS_BUCKET, GEMINI_API_KEY, WHATSAPP_API_VERSION, numberRow, phoneNumberId, msg } = params
  const senderPhone = msg.from as string
  const messageId = msg.id as string
  const startTime = Date.now()

  // Number not registered on the platform at all -> ignore silently
  if (!numberRow) {
    console.warn(`Received message for unregistered phone_number_id=${phoneNumberId}`)
    return
  }

  const accessToken = numberRow.access_token
  if (!accessToken) {
    console.warn(`Number ${phoneNumberId} has no access_token configured`)
    return
  }

  markMessageRead(phoneNumberId, accessToken, messageId, WHATSAPP_API_VERSION).catch(() => {})

  let customerId: number | null = numberRow.customer_id as number | null

  // ---------------- Shared/multi-tenant number resolution ----------------
  // This number has no single owner (is_shared = 1). The sender must first
  // link their number to an office, either by sending "<اسم المكتب> تفعيل"
  // (auto-derived pattern) or the office's own custom activation command
  // (if the office set one — this fully replaces the name-based pattern for
  // that office). After that a session row resolves them automatically for
  // 30 days (renewed on every successful interaction). The office may also
  // set a custom deactivation command to let the sender unlink on demand.
  if (numberRow.is_shared) {
    const messageText: string = msg.type === 'text' ? (msg.text?.body || '') : ''

    // ---- 1) Deactivation command: only relevant if a session already exists ----
    const existingSession = await DB.prepare(
      `SELECT * FROM shared_number_sessions WHERE whatsapp_number_id = ? AND sender_phone = ? AND expires_at >= datetime('now')`
    ).bind(numberRow.id, senderPhone).first<any>()

    if (existingSession && messageText) {
      const linkedCustomer = await DB.prepare('SELECT deactivation_code FROM customers WHERE id = ?')
        .bind(existingSession.customer_id).first<{ deactivation_code: string | null }>()

      if (linkedCustomer?.deactivation_code) {
        const isDeactivation = matchByCustomCommand(
          [{ id: existingSession.id, code: linkedCustomer.deactivation_code }],
          messageText
        )
        if (isDeactivation) {
          await DB.prepare('DELETE FROM shared_number_sessions WHERE id = ?').bind(existingSession.id).run()
          await sendTextMessage(
            phoneNumberId, accessToken, senderPhone,
            '✅ تم إلغاء ربط رقمك بالمكتب. أرسل اسم مكتبك متبوعاً بكلمة "تفعيل" أو أمر التفعيل الخاص بالمكتب للربط من جديد.',
            WHATSAPP_API_VERSION
          ).catch(() => {})
          return
        }
      }
    }

    // ---- 2) Activation attempt (custom command first, then name pattern) ----
    const candidates = await DB.prepare(
      `SELECT DISTINCT cu.id, cu.name, cu.activation_code FROM customers cu
       JOIN subscriptions s ON s.customer_id = cu.id
       JOIN packages p ON p.id = s.package_id
       WHERE p.number_mode = 'shared' AND s.status = 'active' AND s.end_date >= datetime('now')`
    ).all<{ id: number; name: string; activation_code: string | null }>()
    const allCandidates = candidates.results || []

    let matched: { id: number; name: string } | null = null

    if (messageText) {
      const customMatch = matchByCustomCommand(
        allCandidates
          .filter((c) => !!c.activation_code)
          .map((c) => ({ id: c.id, name: c.name, code: c.activation_code })),
        messageText
      )
      if (customMatch) matched = { id: customMatch.id, name: customMatch.name }
    }

    // "تفعيل القائمة" / "تفعيل فحص التاشيره" are fixed per-feature toggle
    // commands (commands.ts), NOT office-activation attempts — exclude them
    // here so extractOfficeActivationCode doesn't misread "القائمة"/"فحص
    // التاشيره" as an office name and reply with a bogus "office not found".
    const isFeatureToggleCommand = parseCommand(messageText)?.type === 'toggle_feature'
    const officeNameRaw = !matched && !isFeatureToggleCommand ? extractOfficeActivationCode(messageText) : null
    if (!matched && officeNameRaw) {
      // Name-based pattern only applies to offices that have NOT set a
      // custom activation command (a custom command fully replaces it).
      const nameCandidates = allCandidates.filter((c) => !c.activation_code)
      matched = matchOfficeByName(nameCandidates, officeNameRaw)
    }

    if (matched) {
      const expiresAt = new Date(Date.now() + SHARED_SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString()
      await DB.prepare(
        `INSERT INTO shared_number_sessions (whatsapp_number_id, sender_phone, customer_id, expires_at, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))
         ON CONFLICT(whatsapp_number_id, sender_phone) DO UPDATE SET customer_id=excluded.customer_id, expires_at=excluded.expires_at, updated_at=datetime('now')`
      ).bind(numberRow.id, senderPhone, matched.id, expiresAt).run()

      await sendTextMessage(
        phoneNumberId, accessToken, senderPhone,
        `تم الربط بمكتب ${matched.name} ✅ أرسل الآن صورة جواز السفر`,
        WHATSAPP_API_VERSION
      ).catch(() => {})
      return
    }

    if (officeNameRaw) {
      // A name-pattern activation attempt was made but nothing matched.
      await sendTextMessage(
        phoneNumberId, accessToken, senderPhone,
        `⚠️ لم يتم العثور على مكتب باسم "${officeNameRaw}". تأكد من كتابة اسم المكتب بشكل صحيح متبوعاً بكلمة "تفعيل"، مثال: معالم الرياض 11 تفعيل`,
        WHATSAPP_API_VERSION
      ).catch(() => {})
      return
    }

    // ---- 3) Not an activation/deactivation message and no session yet:
    // send the unified, admin-editable welcome/activation-prompt message
    // (feature 1) instead of the old hardcoded instructions. Private chats
    // only — groups keep their existing silent behavior unchanged.
    if (!existingSession) {
      const welcomeMsg = (await getSetting(DB, UNACTIVATED_WELCOME_KEY)) || DEFAULT_WELCOME_MESSAGE
      await sendTextMessage(phoneNumberId, accessToken, senderPhone, welcomeMsg, WHATSAPP_API_VERSION).catch(() => {})
      return
    }

    customerId = existingSession.customer_id as number
    // Renew the session on every successful interaction
    const newExpiresAt = new Date(Date.now() + SHARED_SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString()
    DB.prepare(`UPDATE shared_number_sessions SET expires_at=?, updated_at=datetime('now') WHERE id=?`)
      .bind(newExpiresAt, existingSession.id).run().catch(() => {})
  }

  if (!customerId) {
    console.warn(`Unable to resolve customer for phone_number_id=${phoneNumberId}, sender=${senderPhone}`)
    return
  }

  // Fetch customer preferences
  const customer = await DB.prepare('SELECT * FROM customers WHERE id = ?').bind(customerId).first<any>()
  const lang = customer?.reply_language || 'ar'

  const T = lang === 'en'
    ? {
        notImage: '👋 Please send a clear photo of the passport data page to extract the information.',
        suspended: '⚠️ This service is currently suspended. Please contact the account owner.',
        limitReached: '⚠️ Monthly operation limit reached for this subscription. Please contact the account owner to upgrade.',
        unclear: (reason: string) => `⚠️ Image is not clear enough: ${reason || 'please resend a clearer photo of the passport.'}`,
        // notPassport intentionally removed (2026-08-23): the bot now stays
        // silent instead of replying when the image isn't a passport page.
        error: '❌ An error occurred while processing the image. Please try again.',
        result: (r: any) => buildResultMessage(r, 'en', numberRow.extraction_fields)
      }
    : {
        notImage: '👋 من فضلك أرسل صورة واضحة لصفحة بيانات الجواز حتى نتمكن من استخراج المعلومات.',
        suspended: '⚠️ الخدمة موقوفة حالياً على هذا الرقم، يرجى التواصل مع صاحب الحساب.',
        limitReached: '⚠️ تم الوصول للحد الأقصى من العمليات الشهرية المسموح بها في الاشتراك الحالي. يرجى التواصل مع صاحب الحساب للترقية.',
        unclear: (reason: string) => `⚠️ الصورة غير واضحة بشكل كافٍ: ${reason || 'يرجى إرسال صورة أوضح للجواز.'}`,
        // notPassport تمت إزالتها (2026-08-23): البوت أصبح يتجاهل الصورة بصمت
        // بدلاً من الرد بتحذير عندما لا تكون صفحة جواز سفر.
        error: '❌ حدث خطأ أثناء معالجة الصورة، يرجى المحاولة مرة أخرى.',
        result: (r: any) => buildResultMessage(r, 'ar', numberRow.extraction_fields)
      }

  const conversationKey = buildConversationKey({ whatsapp_number_id: numberRow.id, sender_phone: senderPhone })

  // PDF passport support (feature requested 2026-10-04): offices also send
  // the passport page as a scanned PDF document rather than a photo —
  // Gemini's inline_data accepts PDF bytes exactly like image bytes (same
  // approach already proven in smartEmployee.ts's handleAgentGroupDocument),
  // so a 'document' message whose mime_type is application/pdf is treated
  // as equivalent to an 'image' message for the extraction pipeline below.
  // Any other document type (Word/Excel/etc.) is NOT a passport page and
  // falls through to the non-image branch unchanged.
  const isPdfDocument = msg.type === 'document' && msg.document?.mime_type === 'application/pdf'

  // Non-image messages: first try explicit commands (check-now, list,
  // report, suggestion) — these work identically whether the number is
  // private/dedicated or shared. Anything else falls back to the existing
  // per-customer welcome_message / notImage guidance (unchanged).
  if (msg.type !== 'image' && !isPdfDocument) {
    if (msg.type === 'text' && msg.text?.body) {
      // Knowledge Base (feature requested 2026-08-24): log every inbound
      // text message so office FAQs/answers can be mined later. On this
      // channel the sender is always the office's own end-customer (the
      // bot answers automatically), so sender_role will resolve to
      // 'customer' unless this phone was explicitly registered in
      // staff_numbers. Best-effort — must never break message handling.
      logConversationMessage(DB, {
        customerId, conversationKey, direction: 'in', text: msg.text.body, senderIdentifier: senderPhone
      }).catch((err) => console.error('logConversationMessage failed', err))

      const outcome = await handleTextCommand(DB, customer, customerId, conversationKey, lang, msg.text.body).catch((err) => {
        console.error('handleTextCommand failed', err)
        return null
      })
      if (outcome) {
        if (outcome.kind === 'text') {
          await sendTextMessage(phoneNumberId, accessToken, senderPhone, outcome.text, WHATSAPP_API_VERSION).catch(() => {})
        } else if (outcome.kind === 'pdf_report') {
          await DB.prepare(
            `INSERT INTO render_jobs (customer_id, conversation_key, job_type, html, filename) VALUES (?, ?, 'report_pdf', ?, ?)`
          ).bind(customerId, conversationKey, outcome.html, outcome.filename).run()
          await sendTextMessage(
            phoneNumberId, accessToken, senderPhone,
            lang === 'en' ? '📄 Preparing your PDF report, it will arrive here shortly...' : '📄 يتم تجهيز ملف التقرير الآن، سيصلك هنا قريباً...',
            WHATSAPP_API_VERSION
          ).catch(() => {})
        } else if (outcome.kind === 'run_extraction_batch') {
          // "استخراج" (feature 6): process everything queued for this
          // conversation in one batch, then send each result in sequence —
          // the private/shared-number channel can send multiple messages
          // directly via the Graph API, unlike the group bridge below.
          const batchResult = await runExtractionBatch(
            { DB, PASSPORTS_BUCKET, GEMINI_API_KEY, WHATSAPP_API_VERSION },
            customerId,
            conversationKey,
            customer,
            lang,
            MAX_EXTRACTION_BATCH_SIZE,
            new Map([[numberRow.id as number, accessToken as string]])
          ).catch((err) => {
            console.error('runExtractionBatch failed', err)
            return null
          })

          if (batchResult) {
            for (const item of batchResult.processed) {
              // 'not_passport' items carry an empty message by design
              // (2026-08-23: stay silent instead of warning) — skip sending.
              if (!item.message) continue
              await sendTextMessage(phoneNumberId, accessToken, senderPhone, item.message, WHATSAPP_API_VERSION).catch(() => {})
            }
            if (batchResult.remainingQueued > 0) {
              await sendTextMessage(
                phoneNumberId, accessToken, senderPhone,
                lang === 'en'
                  ? `ℹ️ ${batchResult.remainingQueued} image(s) are still queued. Send "استخراج" again to continue processing.`
                  : `ℹ️ لا تزال هناك ${batchResult.remainingQueued} صورة بانتظار الاستخراج. أرسل "استخراج" مرة أخرى للمتابعة.`,
                WHATSAPP_API_VERSION
              ).catch(() => {})
            }
          }
        }
        return
      }
    }
    await sendTextMessage(phoneNumberId, accessToken, senderPhone, customer?.welcome_message || T.notImage, WHATSAPP_API_VERSION).catch(() => {})
    return
  }

  if (customer?.status !== 'active') {
    await sendTextMessage(phoneNumberId, accessToken, senderPhone, T.suspended, WHATSAPP_API_VERSION).catch(() => {})
    return
  }

  // Check active subscription + quota
  const activeSub = await DB.prepare(
    `SELECT * FROM subscriptions WHERE customer_id = ? AND status='active' AND end_date >= datetime('now') ORDER BY end_date DESC LIMIT 1`
  ).bind(customerId).first<any>()

  if (!activeSub) {
    await sendTextMessage(phoneNumberId, accessToken, senderPhone, T.suspended, WHATSAPP_API_VERSION).catch(() => {})
    return
  }

  if (activeSub.operations_used >= activeSub.operations_limit) {
    await sendTextMessage(phoneNumberId, accessToken, senderPhone, T.limitReached, WHATSAPP_API_VERSION).catch(() => {})
    return
  }

  // Feature 6 (Auto-Extract toggle, migration 0009): by explicit user
  // decision on 2026-08-23, extraction ALWAYS runs immediately for every
  // incoming image — it is the platform's own job, not something an office
  // should have to trigger manually. This toggle now controls ONLY whether
  // the detailed "✅ تم استخراج بيانات الجواز بنجاح..." result text is sent
  // back into the conversation (default DISABLED = stay silent on success;
  // the extraction + cumulative-list update still happen in the background
  // regardless). Warning/error replies (not a passport / unclear / failed)
  // are NEVER gated by this toggle — the sender needs to know to retry.
  // See the `feature_auto_extract_enabled` check further below, right
  // before T.result is sent.
  //
  // NOTE: `pending_extractions` / "استخراج" (batch mode) is legacy from an
  // earlier design where disabling this toggle queued images instead of
  // extracting them. No NEW rows are inserted here anymore, but the queue
  // drain path (runExtractionBatch, the "استخراج" command) is kept so any
  // rows created before this change can still be processed by offices that
  // already had images queued.

  // Create operation row (processing)
  const opInsert = await DB.prepare(
    `INSERT INTO operations (whatsapp_number_id, customer_id, sender_phone, message_id, status, source)
     VALUES (?, ?, ?, ?, 'processing', 'whatsapp')`
  ).bind(numberRow.id, customerId, senderPhone, messageId).run()
  const operationId = opInsert.meta.last_row_id

  try {
    if (!GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY غير مهيأ على المنصة')
    }

    // PDF passport support: a document message's media id lives under
    // msg.document.id instead of msg.image.id (see isPdfDocument above).
    const mediaId = isPdfDocument ? msg.document.id : msg.image.id
    const media = await downloadMedia(mediaId, accessToken, WHATSAPP_API_VERSION)

    // Store image/PDF in R2 for audit trail (best-effort, non-blocking on
    // failure). R2 binding may not be configured on every environment —
    // guard against that instead of throwing (was previously causing
    // "Cannot read properties of undefined (reading 'put')" and aborting
    // the whole flow).
    const fileExt = isPdfDocument ? 'pdf' : 'jpg'
    const imageKey = `passports/${customerId}/${operationId}-${Date.now()}.${fileExt}`
    if (PASSPORTS_BUCKET) {
      PASSPORTS_BUCKET.put(imageKey, media.bytes, { httpMetadata: { contentType: media.mimeType } }).catch((err) => {
        console.error('R2 put failed', err)
      })
    }

    const extraction = await extractPassportData(GEMINI_API_KEY, media.base64, media.mimeType)
    const processingTime = Date.now() - startTime

    if (!extraction.is_passport) {
      // By explicit user request (2026-08-23): stay completely silent when
      // the image isn't a passport page at all (e.g. a forwarded document,
      // screenshot, or unrelated photo) — no WhatsApp reply is sent. The
      // outcome is still persisted for audit/reporting purposes.
      await DB.prepare(
        `UPDATE operations SET status='failed', image_key=?, error_message=?, extracted_json=?, processing_time_ms=? WHERE id=?`
      ).bind(imageKey, 'الصورة ليست جواز سفر', JSON.stringify(extraction), processingTime, operationId).run()
      return
    }

    if (!extraction.is_clear) {
      await DB.prepare(
        `UPDATE operations SET status='unclear', image_key=?, error_message=?, extracted_json=?, processing_time_ms=? WHERE id=?`
      ).bind(imageKey, extraction.clarity_reason || 'الصورة غير واضحة', JSON.stringify(extraction), processingTime, operationId).run()
      await sendTextMessage(phoneNumberId, accessToken, senderPhone, T.unclear(extraction.clarity_reason || ''), WHATSAPP_API_VERSION).catch((err) =>
        console.error('sendTextMessage (unclear) failed', err)
      )
      return
    }

    // Duplicate-passport check (feature requested 2026-10-04, required on
    // every channel): look for a prior SUCCESSFUL extraction of the exact
    // same passport_number in this exact same conversation (same sender on
    // this same number), BEFORE persisting this new one so it never matches
    // itself. A warning (with the earlier date/time) is appended to the
    // normal reply below — this never blocks or alters the extraction
    // itself, it only informs the office.
    const duplicateCheck = extraction.passport_number
      ? await checkDuplicatePassportInOperations(DB, extraction.passport_number, { whatsapp_number_id: numberRow.id, sender_phone: senderPhone }).catch(() => ({ isDuplicate: false, firstSeenAt: null }))
      : { isDuplicate: false, firstSeenAt: null }

    // Success: persist extracted fields and increment quota usage
    await DB.batch([
      DB.prepare(
        `UPDATE operations SET status='success', image_key=?, full_name_ar=?, full_name_en=?, passport_number=?,
           nationality=?, date_of_birth=?, date_of_expiry=?, gender=?, extracted_json=?, processing_time_ms=? WHERE id=?`
      ).bind(
        imageKey,
        extraction.full_name_ar || null,
        extraction.full_name_en || null,
        extraction.passport_number || null,
        extraction.nationality || null,
        extraction.date_of_birth || null,
        extraction.date_of_expiry || null,
        extraction.gender || null,
        JSON.stringify(extraction),
        processingTime,
        operationId
      ),
      DB.prepare('UPDATE subscriptions SET operations_used = operations_used + 1 WHERE id = ?').bind(activeSub.id)
    ])

    // Extraction succeeded and is already persisted + quota already
    // incremented above. Feature 6 toggle (default DISABLED) controls ONLY
    // this detailed result text — sending it is best-effort either way (a
    // WhatsApp API error here, e.g. recipient not in the allowed list on a
    // test number, must NOT be reported back to the user as a processing
    // error; the operation record correctly shows 'success' regardless).
    if (customer?.feature_auto_extract_enabled) {
      await sendTextMessage(phoneNumberId, accessToken, senderPhone, T.result(extraction), WHATSAPP_API_VERSION).catch((err) =>
        console.error('sendTextMessage (result) failed', err)
      )
    }

    // Duplicate warning is sent regardless of the feature_auto_extract_enabled
    // toggle above (it's a safety notice, not the optional detailed result).
    if (duplicateCheck.isDuplicate && duplicateCheck.firstSeenAt) {
      await sendTextMessage(phoneNumberId, accessToken, senderPhone, buildDuplicateWarning(duplicateCheck.firstSeenAt, lang), WHATSAPP_API_VERSION).catch((err) =>
        console.error('sendTextMessage (duplicate warning) failed', err)
      )
    }

    // Cumulative running list (feature 2): append this extraction and
    // resend the updated numbered list, best-effort (must not affect the
    // already-successful main extraction outcome above). Gated behind the
    // office's own "تفعيل القائمة" command (defaults to disabled).
    if (customer?.feature_cumulative_list_enabled) {
      try {
        const fieldKeys = parseCumulativeFields(customer?.cumulative_list_fields)
        const resetHours = customer?.cumulative_list_reset_hours ?? 24
        const items = await appendToCumulativeList(DB, customerId, conversationKey, resetHours, fieldKeys, extraction)
        await sendTextMessage(
          phoneNumberId, accessToken, senderPhone,
          buildCumulativeListMessage(items, lang, fieldKeys),
          WHATSAPP_API_VERSION
        ).catch(() => {})
      } catch (err) {
        console.error('Cumulative list update failed', err)
      }
    }

    // Periodic Umrah visa auto-check (feature 4): second, parallel service
    // option alongside the extraction reply above. Only starts if we have
    // both a passport number and a first name to search MOFA with, AND the
    // office has enabled it via "تفعيل فحص التاشيره" (defaults to disabled).
    if (customer?.feature_visa_check_enabled && extraction.passport_number && extraction.full_name_ar) {
      try {
        const fullName = extraction.full_name_ar.trim()
        const firstName = fullName.split(/\s+/)[0]
        // Per-office configurable start delay (migration 0019, admin panel).
        // Falls back to the original 5-minute constant if the column is
        // somehow null/undefined (shouldn't happen post-migration, but kept
        // for safety against any stale/partial customer row).
        const initialDelayMin = Number(customer?.visa_check_initial_delay_min) || VISA_CHECK_INITIAL_DELAY_MIN
        const nextCheckAt = new Date(Date.now() + initialDelayMin * 60 * 1000).toISOString()
        await DB.prepare(
          `INSERT INTO umrah_visa_checks (operation_id, customer_id, conversation_key, passport_number, first_name, full_name, nationality, next_check_at, extraction_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(operationId, customerId, conversationKey, extraction.passport_number, firstName, fullName, extraction.nationality || null, nextCheckAt, riyadhDateKeyNow()).run()
      } catch (err) {
        console.error('Umrah visa check scheduling failed', err)
      }
    }
  } catch (err: any) {
    console.error('Passport processing error', err)
    await DB.prepare(`UPDATE operations SET status='failed', error_message=? WHERE id=?`)
      .bind(String(err?.message || err), operationId)
      .run()
    await sendTextMessage(phoneNumberId, accessToken, senderPhone, T.error, WHATSAPP_API_VERSION).catch(() => {})
  }
}

// =========================================================
// WhatsApp GROUP bridge endpoint
// =========================================================
// Meta's official Cloud API cannot join or receive messages from WhatsApp
// groups (hard platform restriction — see README). To support offices whose
// workflow is centered on a shared WhatsApp group, a separate unofficial
// bridge process (Baileys, running on an external VPS, connected as a normal
// personal WhatsApp number added into each office's group by a human) POSTs
// every group text/image message here. This endpoint runs the exact same
// office-matching + Gemini extraction pipeline as the official number, just
// keyed by group JID instead of phone_number_id/session, and returns a
// plain { reply } string for the bridge to send back into the group —
// it never talks to Meta's Graph API directly.
webhook.post('/bridge/message', async (c) => {
  const { DB, GEMINI_API_KEY, BRIDGE_SECRET } = c.env

  // The bridge is an unofficial process on our own VPS — require a shared
  // secret so this endpoint can't be hit by anyone who finds the URL.
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }

  let payload: {
    group_jid?: string
    group_name?: string
    sender_jid?: string
    type?: 'text' | 'image' | 'document' | 'sticker'
    text?: string
    image_base64?: string
    mime_type?: string
    // 'document' type only (migration 0014, Smart Employee attachments —
    // the "الزمام" PDF agents send alongside the ID photos).
    document_base64?: string
    filename?: string
    // Multi-number bridge support (migration 0015): which registered
    // bridge_numbers row this bridge.js process is running as (its own
    // BRIDGE_NUMBER_ID env var — see bridge/bridge.js). Defaults to 1 (the
    // original/default number) so an un-upgraded bridge.js process that
    // never sends this field keeps working exactly as before.
    bridge_number_id?: number
    group_participant_jids?: string[]
  }
  try {
    payload = await c.req.json()
  } catch {
    return c.json({ error: 'invalid json' }, 400)
  }

  const { group_jid, group_name, sender_jid, type, text, image_base64, mime_type, document_base64, filename, group_participant_jids } = payload
  const bridgeNumberId = payload.bridge_number_id || 1
  if (!group_jid || !sender_jid || !type) {
    return c.json({ error: 'group_jid, sender_jid and type are required' }, 400)
  }

  const startTime = Date.now()

  const existingGroup = await DB.prepare('SELECT * FROM whatsapp_groups WHERE group_jid = ?').bind(group_jid).first<any>()

  // Dedicated Umrah manifest groups are isolated from admin/agent/supplier workflows.
  const manifestGroup = await DB.prepare(
    'SELECT group_name FROM umrah_manifest_groups WHERE group_jid = ? AND is_active = 1'
  ).bind(group_jid).first<{group_name:string}>()
  if (manifestGroup && (type === 'image' || type === 'document')) {
    const manifestBase64 = type === 'image' ? image_base64 : document_base64
    const manifestMime = mime_type || (type === 'image' ? 'image/jpeg' : 'application/octet-stream')
    const manifestReply = await importUmrahManifest(
      DB, GEMINI_API_KEY || '', group_jid, manifestBase64 || '', manifestMime,
      filename || (type === 'image' ? 'umrah-manifest-image' : 'umrah-manifest-document')
    ).catch((err) => {
      console.error('Umrah manifest import failed', err)
      return '⚠️ تعذر قراءة كشف العمرة حالياً. لم يتم تعديل بيانات المتابعة.'
    })
    return manifestReply ? c.json({ reply: manifestReply }) : c.json({})
  }

  // ---------------- Smart Employee: document ("الزمام") / sticker routing ----------------
  // Real-world field observation (2026-10-02): office staff send the
  // "الزمام" PDF as a WhatsApp DOCUMENT (not image) and close a transaction
  // by sending a STICKER rather than typing a fixed phrase. Both only ever
  // matter for an 'agent'/'supplier'-classified group with Smart Employee
  // ENABLED — any other group (including every pre-existing 'bot' group,
  // AND an 'agent'/'supplier'-classified group whose office never turned
  // Smart Employee on) falls through below instead (PDF passport support,
  // feature requested 2026-10-04) rather than being silently ignored.
  //
  // ⚠️ BUG FIXED 2026-10-04 ("قراءة الملفات pdf غير شغالة" — office "مكتب
  // النور" reported PDFs getting zero reply): this gate previously checked
  // ONLY `group_type IN ('agent','supplier')` to decide whether to intercept
  // a 'document' message, THEN separately checked feature_smart_employee_enabled
  // and returned {} silently if it was off — never falling through to the
  // plain-PDF-passport path below. The IMAGE routing a few dozen lines down
  // never had this bug (it checks BOTH conditions together in its `if`), so
  // images worked but PDFs from an agent/supplier-type group with Smart
  // Employee OFF (e.g. a group classified 'agent' via the migration-0016
  // self-service code, on an office that never enabled Smart Employee)
  // silently ate every PDF. Fix: require BOTH conditions (group_type AND
  // feature_smart_employee_enabled) up front, exactly like the image gate.
  const seCustomerForDoc = existingGroup ? await DB.prepare('SELECT * FROM customers WHERE id = ?').bind(existingGroup.customer_id).first<any>() : null
  const isSeDocumentOrSticker = (type === 'document' || type === 'sticker') &&
    existingGroup && (existingGroup.group_type === 'agent' || existingGroup.group_type === 'supplier') &&
    seCustomerForDoc?.feature_smart_employee_enabled

  if (isSeDocumentOrSticker) {
    const seCustomer = seCustomerForDoc

    // Shared supplier-conversation-key resolution (same pattern used by the
    // text/image branches below) — needed by BOTH the document branch (a
    // PDF may turn out to be a passport/iqama, which can trigger an
    // immediate close via advanceAfterDataReceived) and the sticker branch.
    let supplierConvKey: string | null = null
    if (existingGroup.group_type === 'agent' && existingGroup.agent_id) {
      const agentRow = await DB.prepare('SELECT default_supplier_id FROM agents WHERE id = ?').bind(existingGroup.agent_id).first<{ default_supplier_id: number | null }>()
      if (agentRow?.default_supplier_id) {
        const supplierRow = await DB.prepare('SELECT conversation_key FROM suppliers WHERE id = ?').bind(agentRow.default_supplier_id).first<{ conversation_key: string | null }>()
        supplierConvKey = supplierRow?.conversation_key || null
      }
    }

    let seReply: string | null = null
    if (type === 'document' && document_base64 && existingGroup.group_type === 'agent') {
      seReply = await handleAgentGroupDocument(
        { DB, PASSPORTS_BUCKET: c.env.PASSPORTS_BUCKET, GEMINI_API_KEY }, existingGroup.customer_id, group_jid, sender_jid,
        existingGroup.agent_id, supplierConvKey, document_base64, mime_type || 'application/octet-stream', filename || 'document', text || ''
      ).catch((err) => { console.error('handleAgentGroupDocument failed', err); return null })
    } else if (type === 'sticker' && existingGroup.group_type === 'agent' && seCustomer.se_accept_sticker_as_close) {
      seReply = await handleAgentGroupSticker(
        { DB, PASSPORTS_BUCKET: c.env.PASSPORTS_BUCKET }, existingGroup.customer_id, group_jid, supplierConvKey
      ).catch((err) => { console.error('handleAgentGroupSticker failed', err); return null })
    }
    return seReply ? c.json({ reply: seReply }) : c.json({})
  }

  // ---------------- Text message: activation / deactivation ----------------
  if (type === 'text') {
    const messageText = text || ''

    // One-time token activation for dedicated Umrah manifest groups.
    const manifestActivationReply = await handleUmrahManifestGroupActivation(DB, group_jid, messageText)
      .catch((err) => { console.error('Umrah manifest group activation failed', err); return '⚠️ تعذر اعتماد مجموعة كشوف العمرة حالياً.' })
    if (manifestActivationReply) return c.json({ reply: manifestActivationReply })

    // Group administration permissions are handled only inside an already
    // activated generic office group. Agent/supplier groups keep their own
    // independent activation and transaction workflows.
    if (existingGroup && existingGroup.is_admin_group === 1) {
      const manifestAdminReply = await handleUmrahManifestAdminCommand(DB, group_jid, sender_jid, messageText)
        .catch((err) => { console.error('Umrah manifest token creation failed', err); return '⚠️ تعذر إنشاء رمز مجموعة كشوف العمرة حالياً.' })
      if (manifestAdminReply) return c.json({ reply: manifestAdminReply })

      const menuReply = await handleGroupAdminMenuText(DB, group_jid, sender_jid, messageText)
        .catch((err) => { console.error('group admin menu command failed', err); return '⚠️ تعذر عرض قائمة الإدارة حالياً.' })
      if (menuReply) return c.json({ reply: menuReply })
      const adminReply = await handleGroupAdminPermissionText(DB, group_jid, sender_jid, messageText, Array.isArray(group_participant_jids) ? group_participant_jids : [])
        .catch((err) => { console.error('group admin permission command failed', err); return '⚠️ تعذر تنفيذ أمر الصلاحيات حالياً.' })
      if (adminReply) return c.json({ reply: adminReply })
      const crudReply = await handleGroupAdminCrudText(DB, group_jid, sender_jid, messageText)
        .catch((err) => { console.error('group admin CRUD command failed', err); return '⚠️ تعذر تنفيذ أمر الإدارة حالياً.' })
      if (crudReply) return c.json({ reply: crudReply })
    }

    // Deactivation (only if the group is already linked)
    if (existingGroup && messageText) {
      const linkedCustomer = await DB.prepare('SELECT deactivation_code FROM customers WHERE id = ?')
        .bind(existingGroup.customer_id).first<{ deactivation_code: string | null }>()
      if (linkedCustomer?.deactivation_code) {
        const isDeactivation = matchByCustomCommand(
          [{ id: existingGroup.id, code: linkedCustomer.deactivation_code }],
          messageText
        )
        if (isDeactivation) {
          await DB.prepare('DELETE FROM whatsapp_groups WHERE id = ?').bind(existingGroup.id).run()
          return c.json({ reply: '✅ تم إلغاء ربط هذه المجموعة بالمكتب. أرسل اسم المكتب متبوعاً بكلمة "تفعيل" للربط من جديد.' })
        }
      }
    }

    // ---------------- Agent/Supplier self-service activation codes ----------------
    // Feature requested 2026-10-04: "تحديد الوكيل والمورد للمكتب عن طريق
    // انشاء رمز يتم تفعيل في المجموعه للمورد والوكيل خاص بهم مثل أوامر
    // التفعيل" (migration 0016). Checked BEFORE the office-level activation
    // match below so an agent/supplier code always wins even if it happens
    // to also resemble an office name/custom command — these codes are a
    // MORE specific match (they fully determine office + role + link in one
    // step) and are validated unique across both tables at save time
    // (smartEmployeeAdmin.ts), so at most one record can ever match here.
    //
    // Deactivation first (only meaningful if this exact group is already
    // classified as that agent's/supplier's group) — mirrors the office-
    // level deactivation block above, scoped one level deeper.
    if (existingGroup && messageText && (existingGroup.group_type === 'agent' || existingGroup.group_type === 'supplier')) {
      const linkId = existingGroup.group_type === 'agent' ? existingGroup.agent_id : existingGroup.supplier_id
      if (linkId) {
        const table = existingGroup.group_type === 'agent' ? 'agents' : 'suppliers'
        const linkedRecord = await DB.prepare(`SELECT deactivation_code FROM ${table} WHERE id = ?`)
          .bind(linkId).first<{ deactivation_code: string | null }>()
        if (linkedRecord?.deactivation_code) {
          const isDeactivation = matchByCustomCommand(
            [{ id: linkId, code: linkedRecord.deactivation_code }],
            messageText
          )
          if (isDeactivation) {
            await DB.prepare(
              `UPDATE whatsapp_groups SET group_type = 'bot', agent_id = NULL, supplier_id = NULL, updated_at = datetime('now') WHERE id = ?`
            ).bind(existingGroup.id).run()
            await DB.prepare(`UPDATE ${table} SET conversation_key = NULL, updated_at = datetime('now') WHERE id = ?`).bind(linkId).run()
            return c.json({ reply: '✅ تم إلغاء ربط هذه المجموعة. يمكن إرسال رمز تفعيل وكيل/مورد آخر لربطها من جديد.' })
          }
        }
      }
    }

    // Activation attempt: match the message against every active office's
    // agents + suppliers activation_code in one combined pool. No
    // pre-existing office link is required — the agent/supplier record
    // already belongs to a specific office (customer_id), so a single
    // match fully determines office + role + link together.
    if (messageText) {
      const [agentCodeRows, supplierCodeRows] = await Promise.all([
        DB.prepare(
          `SELECT a.id, a.customer_id, a.name, a.activation_code FROM agents a
           JOIN customers cu ON cu.id = a.customer_id
           JOIN subscriptions s ON s.customer_id = cu.id
           WHERE a.activation_code IS NOT NULL AND a.is_active = 1
             AND s.status = 'active' AND s.end_date >= datetime('now')`
        ).all<{ id: number; customer_id: number; name: string; activation_code: string }>(),
        DB.prepare(
          `SELECT sp.id, sp.customer_id, sp.name, sp.activation_code FROM suppliers sp
           JOIN customers cu ON cu.id = sp.customer_id
           JOIN subscriptions s ON s.customer_id = cu.id
           WHERE sp.activation_code IS NOT NULL AND sp.is_active = 1
             AND s.status = 'active' AND s.end_date >= datetime('now')`
        ).all<{ id: number; customer_id: number; name: string; activation_code: string }>()
      ])

      const agentMatch = matchByCustomCommand(
        (agentCodeRows.results || []).map((a) => ({ id: a.id, code: a.activation_code })),
        messageText
      )
      const supplierMatch = !agentMatch
        ? matchByCustomCommand(
            (supplierCodeRows.results || []).map((s) => ({ id: s.id, code: s.activation_code })),
            messageText
          )
        : null

      if (agentMatch || supplierMatch) {
        const roleType = agentMatch ? 'agent' : 'supplier'
        const matchedRow = agentMatch
          ? (agentCodeRows.results || []).find((a) => a.id === agentMatch.id)!
          : (supplierCodeRows.results || []).find((s) => s.id === supplierMatch!.id)!
        const conversationKey = buildConversationKey({ group_jid })
        const table = roleType === 'agent' ? 'agents' : 'suppliers'
        const linkedId = roleType === 'agent' ? matchedRow.id : matchedRow.id
        const expectedAgentId = roleType === 'agent' ? linkedId : null
        const expectedSupplierId = roleType === 'supplier' ? linkedId : null

        // A consumed code is never reusable. An already-completed identical
        // binding is idempotent and does not require the code again.
        if (existingGroup) {
          if (Number(existingGroup.is_admin_group) === 1) {
            return c.json({ reply: '⛔ لا يمكن استخدام رمز وكيل/مورد داخل المجموعة الإدارية.' })
          }
          if (existingGroup.group_type === roleType &&
              Number(existingGroup.customer_id) === Number(matchedRow.customer_id) &&
              Number(existingGroup.agent_id || 0) === Number(expectedAgentId || 0) &&
              Number(existingGroup.supplier_id || 0) === Number(expectedSupplierId || 0)) {
            return c.json({ reply: 'هذه المجموعة مرتبطة بهذا السجل بالفعل. لا حاجة لإعادة إرسال الرمز.' })
          }
          return c.json({ reply: '⛔ هذه المجموعة مرتبطة مسبقاً. لا يمكن تغيير نوعها أو نقلها باستخدام رمز تفعيل.' })
        }

        const otherGroup = await DB.prepare(
          'SELECT group_jid FROM whatsapp_groups WHERE customer_id = ? AND group_type = ? AND agent_id IS ? AND supplier_id IS ? LIMIT 1'
        ).bind(matchedRow.customer_id, roleType, expectedAgentId, expectedSupplierId).first<{ group_jid: string }>()
        if (otherGroup) {
          return c.json({ reply: '⛔ هذا السجل مرتبط بمجموعة أخرى بالفعل. ألغِ الربط من المجموعة الحالية أولاً.' })
        }

        // Atomically claim the one-time code at the record level. Only the
        // request that changes this exact code to NULL may continue.
        const claimed = await DB.prepare(
          `UPDATE ${table} SET activation_code = NULL, conversation_key = ?, updated_at = datetime('now')
           WHERE id = ? AND customer_id = ? AND activation_code = ? AND is_active = 1`
        ).bind(conversationKey, matchedRow.id, matchedRow.customer_id, matchedRow.activation_code).run()
        if (!claimed.meta.changes) {
          return c.json({ reply: '⛔ رمز التفعيل مستخدم مسبقاً أو لم يعد صالحاً. اطلب رمزاً جديداً من الإدارة.' })
        }

        try {
          await DB.prepare(
            `INSERT INTO whatsapp_groups (group_jid, group_name, customer_id, activated_by_jid, bridge_number_id, group_type, agent_id, supplier_id, is_admin_group, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))`
          ).bind(
            group_jid, group_name || null, matchedRow.customer_id, sender_jid, bridgeNumberId,
            roleType, expectedAgentId, expectedSupplierId
          ).run()
        } catch (error) {
          // Restore the code only if this request still owns the unlinked
          // record; never overwrite a later administrative change.
          await DB.prepare(
            `UPDATE ${table} SET activation_code = ?, conversation_key = NULL, updated_at = datetime('now')
             WHERE id = ? AND customer_id = ? AND conversation_key = ? AND activation_code IS NULL`
          ).bind(matchedRow.activation_code, matchedRow.id, matchedRow.customer_id, conversationKey).run()
          throw error
        }

        const roleLabel = roleType === 'agent' ? 'وكيل' : 'مورد'
        return c.json({ reply: `تم ربط هذه المجموعة بـ${roleLabel} "${matchedRow.name}"، وتم استهلاك رمز التفعيل نهائياً ✅` })
      }
    }

    // Activation attempt (custom command first, then name pattern).
    //
    // BUG FIX (2026-10-03): this query was copy-pasted from the OFFICIAL
    // shared-number path above (which correctly restricts candidates to
    // `number_mode='shared'`, since that path is literally the Meta shared
    // number). The Baileys group bridge is a COMPLETELY SEPARATE, unofficial
    // channel — any office, whether on a 'private' or 'shared' package,
    // should be activatable here; `number_mode` is irrelevant to this path
    // and must NOT be filtered on. Leaving the old 'shared' filter in place
    // silently broke every group activation attempt once zero packages had
    // number_mode='shared' active (real production incident, 2026-10-03:
    // a customer's group ["مكتب النور"] could not activate under ANY name —
    // "تفعيل", "عبدالله تفعيل", "تفعيل تجربه" all failed with "لم يتم العثور
    // على مكتب", because `allCandidates` was unconditionally empty).
    const candidates = await DB.prepare(
      `SELECT DISTINCT cu.id, cu.name, cu.activation_code FROM customers cu
       JOIN subscriptions s ON s.customer_id = cu.id
       WHERE s.status = 'active' AND s.end_date >= datetime('now')`
    ).all<{ id: number; name: string; activation_code: string | null }>()
    const allCandidates = candidates.results || []

    let matched: { id: number; name: string } | null = null

    const customMatch = matchByCustomCommand(
      allCandidates.filter((cc) => !!cc.activation_code).map((cc) => ({ id: cc.id, name: cc.name, code: cc.activation_code })),
      messageText
    )
    if (customMatch) matched = { id: customMatch.id, name: customMatch.name }

    // Exclude fixed per-feature toggle commands from office-name matching
    // (see equivalent comment in the private/shared-number path above).
    const isFeatureToggleCommand = parseCommand(messageText)?.type === 'toggle_feature'
    const officeNameRaw = !matched && !isFeatureToggleCommand ? extractOfficeActivationCode(messageText) : null
    if (!matched && officeNameRaw) {
      const nameCandidates = allCandidates.filter((cc) => !cc.activation_code)
      matched = matchOfficeByName(nameCandidates, officeNameRaw)
    }

    if (matched) {
      // The first valid office-activation sender is the permanent primary
      // manager for this group. Never let a later activation overwrite the
      // original manager or silently move an already-linked group to another
      // office. Agent/supplier groups keep their separate activation flow.
      if (existingGroup) {
        if (existingGroup.group_type === 'agent' || existingGroup.group_type === 'supplier') {
          return c.json({ reply: '⚠️ هذه مجموعة وكيل/مورد مرتبطة بالفعل. لا يمكن تحويلها إلى مجموعة إدارية بأمر التفعيل.' })
        }
        if (Number(existingGroup.customer_id) !== Number(matched.id)) {
          return c.json({ reply: '⚠️ هذه المجموعة مرتبطة مسبقاً بمكتب آخر. لا يمكن نقلها إلى مكتب جديد من خلال إعادة التفعيل.' })
        }
        if (existingGroup.activated_by_jid && existingGroup.activated_by_jid !== sender_jid) {
          return c.json({ reply: '⛔ تم اعتماد مدير رئيسي لهذه المجموعة مسبقاً. لا يمكن استبداله بإعادة إرسال أمر التفعيل.' })
        }
      }

      const existingAdminGroup = await DB.prepare(
        `SELECT group_jid FROM whatsapp_groups
         WHERE customer_id = ? AND is_admin_group = 1 AND group_jid != ? LIMIT 1`
      ).bind(matched.id, group_jid).first<{ group_jid: string }>()
      if (existingAdminGroup) {
        return c.json({ reply: '⚠️ لهذا المكتب مجموعة إدارية معتمدة بالفعل. لا يمكن اعتماد مجموعة إدارية ثانية.' })
      }

      await DB.prepare(
        `INSERT INTO whatsapp_groups (group_jid, group_name, customer_id, activated_by_jid, bridge_number_id, is_admin_group, updated_at)
         VALUES (?, ?, ?, ?, ?, CASE WHEN EXISTS (
           SELECT 1 FROM whatsapp_groups WHERE customer_id = ? AND is_admin_group = 1 AND group_jid != ?
         ) THEN 0 ELSE 1 END, datetime('now'))
         ON CONFLICT(group_jid) DO UPDATE SET group_name=excluded.group_name,
           activated_by_jid=COALESCE(whatsapp_groups.activated_by_jid, excluded.activated_by_jid),
           bridge_number_id=COALESCE(whatsapp_groups.bridge_number_id, excluded.bridge_number_id),
           is_admin_group=1,
           updated_at=datetime('now')`
      ).bind(group_jid, group_name || null, matched.id, sender_jid, bridgeNumberId, matched.id, group_jid).run()
      return c.json({ reply: `تم ربط هذه المجموعة بمكتب ${matched.name} ✅ يمكن لأي عضو الآن إرسال صور جوازات السفر داخل المجموعة.` })
    }

    if (officeNameRaw) {
      return c.json({ reply: `⚠️ لم يتم العثور على مكتب باسم "${officeNameRaw}". تأكد من كتابة اسم المكتب بشكل صحيح متبوعاً بكلمة "تفعيل".` })
    }

    if (!existingGroup) {
      // Not an activation message and the group isn't linked yet — stay
      // silent instead of replying to every unrelated chit-chat message in
      // the group (unlike the 1:1 number where every message gets a reply).
      return c.json({})
    }

    // ---------------- Smart Employee (الموظف الذكي) routing ----------------
    // Only kicks in for groups the admin explicitly classified as 'agent'
    // or 'supplier' (migration 0013) AND whose office has opted into the
    // feature — every pre-existing 'bot' group (the only type that ever
    // existed before this) falls straight through to the unchanged logic
    // below, byte-for-byte identical to its pre-migration behavior.
    if (existingGroup.group_type === 'agent' || existingGroup.group_type === 'supplier') {
      const seCustomer = await DB.prepare('SELECT * FROM customers WHERE id = ?').bind(existingGroup.customer_id).first<any>()
      if (seCustomer?.feature_smart_employee_enabled) {
        let seReply: string | null = null
        if (existingGroup.group_type === 'agent') {
          let supplierConvKey: string | null = null
          if (existingGroup.agent_id) {
            const agentRow = await DB.prepare('SELECT default_supplier_id FROM agents WHERE id = ?').bind(existingGroup.agent_id).first<{ default_supplier_id: number | null }>()
            if (agentRow?.default_supplier_id) {
              const supplierRow = await DB.prepare('SELECT conversation_key FROM suppliers WHERE id = ?').bind(agentRow.default_supplier_id).first<{ conversation_key: string | null }>()
              supplierConvKey = supplierRow?.conversation_key || null
            }
          }
          seReply = await handleAgentGroupText(
            { DB, GEMINI_API_KEY }, existingGroup.customer_id, group_jid, existingGroup.agent_id, supplierConvKey, messageText,
            parseCustomPhraseList(seCustomer.se_close_phrases)
          ).catch((err) => { console.error('handleAgentGroupText failed', err); return null })
        } else {
          seReply = await handleSupplierGroupText({ DB, GEMINI_API_KEY }, existingGroup.customer_id, messageText)
            .catch((err) => { console.error('handleSupplierGroupText failed', err); return null })
        }
        return seReply ? c.json({ reply: seReply }) : c.json({})
      }
    }

    // Knowledge Base (feature requested 2026-08-24): log every text message
    // exchanged inside an already-linked group — this is exactly where real
    // staff<->client Q&A happens (general chat, not just bot commands), so
    // it must be logged here regardless of whether it also matches a
    // command below. sender_jid resolves to 'staff' only if the office
    // explicitly registered it in staff_numbers; everyone else is
    // 'customer' and is never treated as a confirmed answer by the
    // analysis prompt. Best-effort — must never break message handling.
    logConversationMessage(DB, {
      customerId: existingGroup.customer_id, conversationKey: buildConversationKey({ group_jid }),
      direction: 'in', text: messageText, senderIdentifier: sender_jid
    }).catch((err) => console.error('logConversationMessage failed (group)', err))

    // Linked group: the only other text commands supported are the
    // per-feature enable/disable toggles (Feature 2 / Feature 4 / Feature 6),
    // "استخراج" (Feature 6, run the queued-images batch), and "بوت" (help
    // message listing every command). Anything else stays silent (avoid
    // spamming an active group conversation with guidance on every text
    // message).
    const groupCmd = parseCommand(messageText)
    if (groupCmd?.type === 'toggle_feature' || groupCmd?.type === 'extract_now' || groupCmd?.type === 'help') {
      const linkedCustomer = await DB.prepare('SELECT * FROM customers WHERE id = ?')
        .bind(existingGroup.customer_id).first<any>()
      const groupLang = linkedCustomer?.reply_language === 'en' ? 'en' : 'ar'
      const groupConversationKey = buildConversationKey({ group_jid })
      const outcome = await handleTextCommand(DB, linkedCustomer, existingGroup.customer_id, groupConversationKey, groupLang, messageText)
      if (outcome?.kind === 'text') {
        return c.json({ reply: outcome.text })
      }
      if (outcome?.kind === 'run_extraction_batch') {
        // Group bridge only supports a single { reply } string per inbound
        // webhook call — concatenate every processed item's message plus an
        // optional "remaining queued" note into one reply.
        const batchResult = await runExtractionBatch(
          { DB, GEMINI_API_KEY },
          existingGroup.customer_id,
          groupConversationKey,
          linkedCustomer,
          groupLang,
          MAX_EXTRACTION_BATCH_SIZE,
          null
        ).catch((err) => {
          console.error('runExtractionBatch failed (group)', err)
          return null
        })

        if (!batchResult) {
          return c.json({ reply: groupLang === 'en' ? '❌ An error occurred while processing the queued images.' : '❌ حدث خطأ أثناء معالجة الصور المنتظرة.' })
        }

        // 'not_passport' items carry an empty message by design (2026-08-23:
        // stay silent instead of warning) — filter them out before joining.
        const parts = batchResult.processed.map((item) => item.message).filter((m) => m.length > 0)
        if (batchResult.remainingQueued > 0) {
          parts.push(
            groupLang === 'en'
              ? `ℹ️ ${batchResult.remainingQueued} image(s) are still queued. Send "استخراج" again to continue processing.`
              : `ℹ️ لا تزال هناك ${batchResult.remainingQueued} صورة بانتظار الاستخراج. أرسل "استخراج" مرة أخرى للمتابعة.`
          )
        }
        // If every queued item was 'not_passport' (now silent) and nothing
        // remains queued, parts can end up empty — return no reply at all
        // rather than an empty string.
        return parts.length > 0 ? c.json({ reply: parts.join('\n\n') }) : c.json({})
      }
    }

    return c.json({})
  }

  // ---------------- Image/PDF message: run the extraction pipeline ----------------
  // PDF passport support (feature requested 2026-10-04): a plain 'bot'-type
  // group (no Smart Employee role) may also receive the passport page as a
  // PDF document instead of a photo — Gemini's inline_data accepts PDF
  // bytes exactly like image bytes. 'sticker' and any non-PDF document type
  // reaching this point belong to no group role that handles them -> stay
  // silent, same as before this feature.
  const isPdfGroupDocument = type === 'document' && mime_type === 'application/pdf'
  if (type === 'sticker' || (type === 'document' && !isPdfGroupDocument)) {
    return c.json({})
  }
  const mediaBase64 = isPdfGroupDocument ? document_base64 : image_base64

  if (!existingGroup) {
    // Image/PDF sent before the group was ever activated for an office —
    // stay silent (we don't know which office/quota to charge this to).
    return c.json({})
  }

  const customerId = existingGroup.customer_id as number
  const customer = await DB.prepare('SELECT * FROM customers WHERE id = ?').bind(customerId).first<any>()
  const lang = customer?.reply_language || 'ar'

  // ---------------- Smart Employee (الموظف الذكي) routing (images) ----------------
  if ((existingGroup.group_type === 'agent' || existingGroup.group_type === 'supplier') && customer?.feature_smart_employee_enabled) {
    if (!image_base64) return c.json({})
    let seReply: string | null = null
    if (existingGroup.group_type === 'agent') {
      let supplierConvKey: string | null = null
      if (existingGroup.agent_id) {
        const agentRow = await DB.prepare('SELECT default_supplier_id FROM agents WHERE id = ?').bind(existingGroup.agent_id).first<{ default_supplier_id: number | null }>()
        if (agentRow?.default_supplier_id) {
          const supplierRow = await DB.prepare('SELECT conversation_key FROM suppliers WHERE id = ?').bind(agentRow.default_supplier_id).first<{ conversation_key: string | null }>()
          supplierConvKey = supplierRow?.conversation_key || null
        }
      }
      seReply = await handleAgentGroupImage(
        { DB, PASSPORTS_BUCKET: c.env.PASSPORTS_BUCKET, GEMINI_API_KEY }, customerId, customer, group_jid, sender_jid,
        existingGroup.agent_id, supplierConvKey, image_base64, mime_type || 'image/jpeg'
      ).catch((err) => { console.error('handleAgentGroupImage failed', err); return null })
    } else {
      seReply = await handleSupplierGroupImage(
        { DB, PASSPORTS_BUCKET: c.env.PASSPORTS_BUCKET, GEMINI_API_KEY }, customerId, existingGroup.supplier_id,
        image_base64, mime_type || 'image/jpeg', text || ''
      ).catch((err) => { console.error('handleSupplierGroupImage failed', err); return null })
    }
    return seReply ? c.json({ reply: seReply }) : c.json({})
  }

  const T = lang === 'en'
    ? {
        suspended: '⚠️ This service is currently suspended. Please contact the account owner.',
        limitReached: '⚠️ Monthly operation limit reached for this subscription. Please contact the account owner to upgrade.',
        unclear: (reason: string) => `⚠️ Image is not clear enough: ${reason || 'please resend a clearer photo of the passport.'}`,
        // notPassport intentionally removed (2026-08-23): the bot now stays
        // silent instead of replying when the image isn't a passport page.
        error: '❌ An error occurred while processing the image. Please try again.',
        result: (r: any) => buildResultMessage(r, 'en', null)
      }
    : {
        suspended: '⚠️ الخدمة موقوفة حالياً على هذا المكتب، يرجى التواصل مع صاحب الحساب.',
        limitReached: '⚠️ تم الوصول للحد الأقصى من العمليات الشهرية المسموح بها في الاشتراك الحالي. يرجى التواصل مع صاحب الحساب للترقية.',
        unclear: (reason: string) => `⚠️ الصورة غير واضحة بشكل كافٍ: ${reason || 'يرجى إرسال صورة أوضح للجواز.'}`,
        // notPassport تمت إزالتها (2026-08-23): البوت أصبح يتجاهل الصورة بصمت
        // بدلاً من الرد بتحذير عندما لا تكون صفحة جواز سفر.
        error: '❌ حدث خطأ أثناء معالجة الصورة، يرجى المحاولة مرة أخرى.',
        result: (r: any) => buildResultMessage(r, 'ar', null)
      }

  if (customer?.status !== 'active') {
    return c.json({ reply: T.suspended })
  }

  const activeSub = await DB.prepare(
    `SELECT * FROM subscriptions WHERE customer_id = ? AND status='active' AND end_date >= datetime('now') ORDER BY end_date DESC LIMIT 1`
  ).bind(customerId).first<any>()

  if (!activeSub) {
    return c.json({ reply: T.suspended })
  }
  if (activeSub.operations_used >= activeSub.operations_limit) {
    return c.json({ reply: T.limitReached })
  }

  if (!mediaBase64) {
    return c.json({ reply: T.error })
  }

  const groupConversationKey = buildConversationKey({ group_jid })

  // Feature 6 (Auto-Extract toggle, migration 0009): by explicit user
  // decision on 2026-08-23, extraction ALWAYS runs immediately for every
  // incoming group image — see the matching comment in the private/shared-
  // number handler above for the full rationale. This toggle now only
  // gates the detailed result text sent below (default DISABLED = silent
  // on success; warning/error replies are never gated by it).

  const opInsert = await DB.prepare(
    `INSERT INTO operations (customer_id, sender_phone, group_jid, status, source)
     VALUES (?, ?, ?, 'processing', 'whatsapp_group')`
  ).bind(customerId, sender_jid, group_jid).run()
  const operationId = opInsert.meta.last_row_id

  try {
    if (!GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY غير مهيأ على المنصة')
    }

    // PDF passport support: mediaBase64 resolves to document_base64 (PDF)
    // or image_base64 depending on isPdfGroupDocument above; mime_type is
    // already 'application/pdf' in that case (set by the bridge).
    const extraction = await extractPassportData(GEMINI_API_KEY, mediaBase64, mime_type || 'image/jpeg')
    const processingTime = Date.now() - startTime

    if (!extraction.is_passport) {
      // By explicit user request (2026-08-23): stay completely silent when
      // the image isn't a passport page at all — no reply is sent to the
      // group. The outcome is still persisted for audit/reporting purposes.
      await DB.prepare(
        `UPDATE operations SET status='failed', error_message=?, extracted_json=?, processing_time_ms=? WHERE id=?`
      ).bind('الصورة ليست جواز سفر', JSON.stringify(extraction), processingTime, operationId).run()
      return c.json({})
    }

    if (!extraction.is_clear) {
      await DB.prepare(
        `UPDATE operations SET status='unclear', error_message=?, extracted_json=?, processing_time_ms=? WHERE id=?`
      ).bind(extraction.clarity_reason || 'الصورة غير واضحة', JSON.stringify(extraction), processingTime, operationId).run()
      return c.json({ reply: T.unclear(extraction.clarity_reason || '') })
    }

    // Duplicate-passport check (feature requested 2026-10-04, required on
    // every channel): same conversation = same WhatsApp group here. Checked
    // BEFORE persisting this new extraction so it never matches itself.
    const duplicateCheck = extraction.passport_number
      ? await checkDuplicatePassportInOperations(DB, extraction.passport_number, { group_jid }).catch(() => ({ isDuplicate: false, firstSeenAt: null }))
      : { isDuplicate: false, firstSeenAt: null }

    await DB.batch([
      DB.prepare(
        `UPDATE operations SET status='success', full_name_ar=?, full_name_en=?, passport_number=?,
           nationality=?, date_of_birth=?, date_of_expiry=?, gender=?, extracted_json=?, processing_time_ms=? WHERE id=?`
      ).bind(
        extraction.full_name_ar || null,
        extraction.full_name_en || null,
        extraction.passport_number || null,
        extraction.nationality || null,
        extraction.date_of_birth || null,
        extraction.date_of_expiry || null,
        extraction.gender || null,
        JSON.stringify(extraction),
        processingTime,
        operationId
      ),
      DB.prepare('UPDATE subscriptions SET operations_used = operations_used + 1 WHERE id = ?').bind(activeSub.id)
    ])

    // Feature 6 toggle (default DISABLED) controls ONLY this detailed result
    // text — the extraction itself already ran and was persisted above
    // regardless of this flag. Starts empty; the cumulative-list text below
    // is appended independently (its own "تفعيل القائمة" flag, unrelated to
    // this one) so it still reaches the group even when this is off.
    let reply = customer?.feature_auto_extract_enabled ? T.result(extraction) : ''

    // Duplicate warning is appended regardless of the feature_auto_extract_enabled
    // toggle above (it's a safety notice, not the optional detailed result).
    if (duplicateCheck.isDuplicate && duplicateCheck.firstSeenAt) {
      reply += (reply ? '\n\n' : '') + buildDuplicateWarning(duplicateCheck.firstSeenAt, lang)
    }

    // Cumulative running list (feature 2) + periodic Umrah visa auto-check
    // (feature 4): same behavior as the private/shared-number path, but this
    // handler only returns a single `reply` string per incoming message (the
    // Baileys bridge relays exactly one reply), so the cumulative-list
    // message is appended to the same reply instead of being sent separately.
    if (customer?.feature_cumulative_list_enabled) {
      try {
        const fieldKeys = parseCumulativeFields(customer?.cumulative_list_fields)
        const resetHours = customer?.cumulative_list_reset_hours ?? 24
        const items = await appendToCumulativeList(DB, customerId, groupConversationKey, resetHours, fieldKeys, extraction)
        reply += (reply ? '\n\n' : '') + buildCumulativeListMessage(items, lang, fieldKeys)
      } catch (err) {
        console.error('Cumulative list update failed (group)', err)
      }
    }

    if (customer?.feature_visa_check_enabled && extraction.passport_number && extraction.full_name_ar) {
      try {
        const fullName = extraction.full_name_ar.trim()
        const firstName = fullName.split(/\s+/)[0]
        const initialDelayMin = Number(customer?.visa_check_initial_delay_min) || VISA_CHECK_INITIAL_DELAY_MIN
        const nextCheckAt = new Date(Date.now() + initialDelayMin * 60 * 1000).toISOString()
        await DB.prepare(
          `INSERT INTO umrah_visa_checks (operation_id, customer_id, conversation_key, passport_number, first_name, full_name, nationality, next_check_at, extraction_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(operationId, customerId, groupConversationKey, extraction.passport_number, firstName, fullName, extraction.nationality || null, nextCheckAt, riyadhDateKeyNow()).run()
      } catch (err) {
        console.error('Umrah visa check scheduling failed (group)', err)
      }
    }

    // Both feature 6 (detailed result) and feature 2 (cumulative list) may
    // be disabled at once, leaving `reply` empty — stay silent rather than
    // sending a blank message into the group.
    return reply ? c.json({ reply }) : c.json({})
  } catch (err: any) {
    console.error('Group passport processing error', err)
    await DB.prepare(`UPDATE operations SET status='failed', error_message=? WHERE id=?`)
      .bind(String(err?.message || err), operationId)
      .run()
    return c.json({ reply: T.error })
  }
})

// =====================================================================
// Umrah visa periodic checker API (feature 4) — consumed by the separate
// VPS process (Playwright + Gemini Vision for the captcha), which polls
// for pending checks and reports results back. Secured with
// VISA_CHECKER_SECRET (independent from BRIDGE_SECRET so either
// integration can be rotated on its own).
// =====================================================================

function requireVisaCheckerAuth(c: any): Response | null {
  const { VISA_CHECKER_SECRET } = c.env
  if (!VISA_CHECKER_SECRET || c.req.header('x-visa-checker-secret') !== VISA_CHECKER_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  return null
}

// GET /webhook/visa-checks/pending
// Returns checks whose next_check_at has passed, and atomically marks them
// 'checking' (so a slow VPS run + an overlapping poll don't double-process
// the same check). limit caps how many the VPS pulls per poll cycle.
webhook.get('/visa-checks/pending', async (c) => {
  const authErr = requireVisaCheckerAuth(c)
  if (authErr) return authErr
  const { DB } = c.env
  const limit = Math.min(parseInt(c.req.query('limit') || '10', 10) || 10, 50)

  // Self-healing recovery (fixed 2026-08-24): a row is marked 'checking'
  // right when it's handed to the VPS checker, but nothing previously ever
  // moved it back if the checker crashed/restarted mid-check (e.g. Chromium
  // page.click hanging on a leftover MOFA error modal — see checker.js
  // dismissErrorModal fix — or a PM2 restart) before it could POST a
  // result back. Such rows stayed 'checking' forever and were silently
  // never retried, which is the root cause behind "visas not printing".
  // Any 'checking' row older than this staleness window is assumed
  // abandoned and is recovered back to 'pending' so it re-enters the
  // normal poll queue.
  const STALE_CHECKING_MINUTES = 5
  await DB.prepare(
    `UPDATE umrah_visa_checks SET status='pending', last_error='تمت إعادة الجدولة تلقائياً بعد انقطاع الفحص السابق', updated_at=datetime('now')
     WHERE status='checking' AND last_checked_at <= datetime('now', '-' || ? || ' minutes')`
  ).bind(STALE_CHECKING_MINUTES).run()

  const due = await DB.prepare(
    `SELECT * FROM umrah_visa_checks WHERE status = 'pending' AND datetime(next_check_at) <= datetime('now') ORDER BY next_check_at ASC LIMIT ?`
  ).bind(limit).all<any>()
  const rows = due.results || []
  if (rows.length === 0) return c.json({ checks: [] })

  const ids = rows.map((r) => r.id)
  await DB.batch(
    ids.map((id) => DB.prepare(
      `UPDATE umrah_visa_checks SET status='checking', check_count = check_count + 1, last_checked_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`
    ).bind(id))
  )

  return c.json({
    checks: rows.map((r) => ({
      id: r.id,
      passport_number: r.passport_number,
      first_name: r.first_name,
      nationality: r.nationality,
      check_count: r.check_count + 1
    }))
  })
})

// Builds the visa-ready delivery caption. Uses the richer template (name /
// passport / visa type / valid-from date) whenever the VPS checker managed
// to scrape those structured fields from the MOFA result page; falls back
// to the older simple caption if visa_type/valid_from weren't provided
// (e.g. MOFA page layout changed and the scrape came up empty) so delivery
// never silently fails just because the extra detail is missing.
function buildVisaReadyCaption(check: any, visaType?: string | null, validFrom?: string | null, officeLabel?: string | null): string {
  const name = check.full_name || check.first_name
  let caption: string
  if (visaType || validFrom) {
    const lines = [
      '✨ تأشيرتك جاهزة ! ✅',
      `👤 الاسم: ${name}`,
      `🎫 الجواز: ${check.passport_number}`
    ]
    if (visaType) lines.push(`نوع التأشيرة: ${visaType}`)
    if (validFrom) lines.push(`صالحة اعتباراً من : ${validFrom}`)
    caption = lines.join('\n')
  } else {
    caption = `✅ تأشيرة العمرة الخاصة بـ ${check.first_name} (${check.passport_number}) جاهزة.`
  }
  // Office-name label (feature requested 2026-10-04): appended UNDER the
  // visa details, admin-editable per office via customers.visa_caption_office_label
  // (falls back to the office's own customers.name when left blank — see
  // migration 0017 and admin.ts PUT /customers/:id).
  if (officeLabel) caption += `\n${officeLabel}`
  return caption
}

// POST /webhook/visa-checks/:id/result
// Body: { status: 'found', pdf_base64, pdf_mime_type?, visa_type?, valid_from? }
// to deliver the PDF and mark done (visa_type/valid_from are the structured
// fields scraped from the MOFA result page, used to build the detailed
// caption — see buildVisaReadyCaption above), OR { status: 'not_ready' } to
// reschedule +VISA_CHECK_RETRY_INTERVAL_MIN minutes, OR { status: 'failed',
// error } to record an error and reschedule the same way (the checker keeps
// retrying automatically; there is no terminal failure state here by design
// — MOFA/network hiccups should not silently stop retries. An admin/customer
// can still be added later if a hard stop is ever needed).
webhook.post('/visa-checks/:id/result', async (c) => {
  const authErr = requireVisaCheckerAuth(c)
  if (authErr) return authErr
  const { DB, WHATSAPP_API_VERSION } = c.env
  const id = parseInt(c.req.param('id'), 10)
  if (!id) return c.json({ error: 'invalid id' }, 400)

  const check = await DB.prepare('SELECT * FROM umrah_visa_checks WHERE id = ?').bind(id).first<any>()
  if (!check) return c.json({ error: 'not found' }, 404)

  let body: { status?: string; pdf_base64?: string; pdf_mime_type?: string; error?: string; visa_type?: string; valid_from?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid json' }, 400)
  }

  if (body.status === 'found') {
    if (!body.pdf_base64) return c.json({ error: 'pdf_base64 is required when status=found' }, 400)

    // Stale-visa-date guard (feature requested 2026-10-04): "يتم طباعه
    // التأشيرة التي تاريخها بعد تلقي صورة الجواز" — a visa whose own
    // `valid_from` date is BEFORE the date this passport photo was
    // received (`check.extraction_date`) is almost certainly an old,
    // previously-issued visa that MOFA's search matched again, NOT the
    // new one this specific extraction is waiting for. Reject it the same
    // way `not_ready` is handled (reschedule +VISA_CHECK_RETRY_INTERVAL_MIN)
    // instead of delivering it — the checker keeps retrying automatically.
    // If the date can't be parsed, or extraction_date wasn't recorded
    // (rows scheduled before migration 0017), skip the check and deliver
    // as before rather than risk blocking a legitimate visa.
    if (body.valid_from && check.extraction_date) {
      const validFromKey = parseMofaDateToKey(body.valid_from)
      if (validFromKey && validFromKey < check.extraction_date) {
        const nextCheckAt = new Date(Date.now() + resolveVisaRetryMinutes(check.check_count) * 60 * 1000).toISOString()
        await DB.prepare(
          `UPDATE umrah_visa_checks SET status='pending', next_check_at=?, last_error=?, updated_at=datetime('now') WHERE id=?`
        ).bind(nextCheckAt, `تأشيرة قديمة التاريخ (${body.valid_from}) أسبق من تاريخ استلام الجواز — أعيدت الجدولة`, id).run()
        return c.json({ ok: true, stale: true, next_check_at: nextCheckAt })
      }
    }

    const customer = await DB.prepare('SELECT name, visa_caption_office_label FROM customers WHERE id = ?').bind(check.customer_id).first<any>()
    const officeLabel = customer?.visa_caption_office_label || customer?.name || null

    const deliverResult = await deliverToConversation(
      DB,
      check.conversation_key,
      {
        kind: 'document',
        base64: body.pdf_base64,
        mimeType: body.pdf_mime_type || 'application/pdf',
        filename: `تأشيرة-عمرة-${check.passport_number}.pdf`,
        caption: buildVisaReadyCaption(check, body.visa_type, body.valid_from, officeLabel)
      },
      WHATSAPP_API_VERSION
    )

    await DB.prepare(
      `UPDATE umrah_visa_checks SET status='found', found_at=datetime('now'), visa_type=?, valid_from=?, last_error=?, updated_at=datetime('now') WHERE id=?`
    ).bind(body.visa_type || null, body.valid_from || null, deliverResult.ok ? null : `delivery failed: ${deliverResult.error}`, id).run()

    return c.json({ ok: true, delivered: deliverResult.ok })
  }

  if (body.status === 'not_ready' || body.status === 'failed') {
    // FIX (2026-10-05): the VPS checker tags its error message with a
    // "[quota]" prefix when it trips its own Gemini-quota circuit breaker
    // (see checker.js tripQuotaBreaker). Honor that here too with a much
    // longer reschedule — the normal 5-minute retry interval is meant for
    // "visa not issued yet / transient site hiccup", not "the shared daily
    // AI quota is exhausted", which cannot recover in 5 minutes and would
    // otherwise just re-enter the pending queue and get retried again at
    // the same wasteful cadence as soon as the VPS breaker's own 1h window
    // expires independently per-passport.
    const isQuotaFailure = body.status === 'failed' && typeof body.error === 'string' && body.error.startsWith('[quota]')
    const retryMinutes = isQuotaFailure ? VISA_CHECK_QUOTA_BACKOFF_MIN : resolveVisaRetryMinutes(check.check_count)
    const nextCheckAt = new Date(Date.now() + retryMinutes * 60 * 1000).toISOString()
    await DB.prepare(
      `UPDATE umrah_visa_checks SET status='pending', next_check_at=?, last_error=?, updated_at=datetime('now') WHERE id=?`
    ).bind(nextCheckAt, body.status === 'failed' ? (body.error || 'unknown error') : null, id).run()
    return c.json({ ok: true, next_check_at: nextCheckAt })
  }

  return c.json({ error: `unrecognized status: ${body.status}` }, 400)
})

// =====================================================================
// Render jobs API (feature 5, PDF-format reports) — same VPS process
// (already running Playwright for the visa checker) renders the HTML to
// PDF via page.pdf() and delivers it to the originating conversation.
// =====================================================================

webhook.get('/render-jobs/pending', async (c) => {
  const authErr = requireVisaCheckerAuth(c)
  if (authErr) return authErr
  const { DB } = c.env
  const limit = Math.min(parseInt(c.req.query('limit') || '5', 10) || 5, 20)

  const due = await DB.prepare(
    `SELECT * FROM render_jobs WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`
  ).bind(limit).all<any>()
  const rows = due.results || []
  if (rows.length === 0) return c.json({ jobs: [] })

  const ids = rows.map((r) => r.id)
  await DB.batch(
    ids.map((id) => DB.prepare(`UPDATE render_jobs SET status='rendering', updated_at=datetime('now') WHERE id = ?`).bind(id))
  )

  return c.json({
    jobs: rows.map((r) => ({ id: r.id, html: r.html, filename: r.filename }))
  })
})

// POST /webhook/render-jobs/:id/result
// Body: { status: 'done', pdf_base64 } or { status: 'failed', error }
webhook.post('/render-jobs/:id/result', async (c) => {
  const authErr = requireVisaCheckerAuth(c)
  if (authErr) return authErr
  const { DB, WHATSAPP_API_VERSION } = c.env
  const id = parseInt(c.req.param('id'), 10)
  if (!id) return c.json({ error: 'invalid id' }, 400)

  const job = await DB.prepare('SELECT * FROM render_jobs WHERE id = ?').bind(id).first<any>()
  if (!job) return c.json({ error: 'not found' }, 404)

  let body: { status?: string; pdf_base64?: string; error?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid json' }, 400)
  }

  if (body.status === 'done') {
    if (!body.pdf_base64) return c.json({ error: 'pdf_base64 is required when status=done' }, 400)

    const deliverResult = await deliverToConversation(
      DB,
      job.conversation_key,
      { kind: 'document', base64: body.pdf_base64, mimeType: 'application/pdf', filename: job.filename },
      WHATSAPP_API_VERSION
    )

    await DB.prepare(
      `UPDATE render_jobs SET status='done', error=?, updated_at=datetime('now') WHERE id=?`
    ).bind(deliverResult.ok ? null : `delivery failed: ${deliverResult.error}`, id).run()

    return c.json({ ok: true, delivered: deliverResult.ok })
  }

  if (body.status === 'failed') {
    await DB.prepare(
      `UPDATE render_jobs SET status='failed', error=?, updated_at=datetime('now') WHERE id=?`
    ).bind(body.error || 'unknown error', id).run()
    return c.json({ ok: true })
  }

  return c.json({ error: `unrecognized status: ${body.status}` }, 400)
})

// =====================================================================
// Group outbox API — polled by the Baileys bridge process (same VPS) to
// deliver asynchronous messages (visa PDFs, PDF reports) into groups,
// since the official Cloud API has no way to push into a group and the
// bridge only otherwise replies in direct response to an inbound message.
// Reuses BRIDGE_SECRET (same trust boundary as /bridge/message).
// =====================================================================

webhook.get('/bridge/outbox', async (c) => {
  const { DB, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const limit = Math.min(parseInt(c.req.query('limit') || '10', 10) || 10, 50)
  // Multi-number bridge support (migration 0015): each bridge.js process
  // only polls for items tagged with its OWN bridge_number_id, otherwise
  // two or more processes would race to deliver the same group's queue (or
  // a process with no live socket in that group would grab and silently
  // fail items meant for a different number). Defaults to 1 so an
  // un-upgraded bridge.js (no ?bridge_number_id=) keeps its original
  // single-number behavior unchanged.
  const bridgeNumberId = parseInt(c.req.query('bridge_number_id') || '1', 10) || 1

  const pending = await DB.prepare(
    `SELECT * FROM group_outbox WHERE status = 'pending' AND bridge_number_id = ? ORDER BY created_at ASC LIMIT ?`
  ).bind(bridgeNumberId, limit).all<any>()

  return c.json({
    items: (pending.results || []).map((r: any) => ({
      id: r.id,
      group_jid: r.group_jid,
      kind: r.kind,
      text: r.text,
      document_base64: r.document_base64,
      document_mime_type: r.document_mime_type,
      filename: r.filename
    }))
  })
})

// Fix 2026-10-04 (real production bug, transaction UMR-260002): historical
// data showed 104/130 (80%) of ALL group_outbox rows ever created ended in
// permanent 'failed' with a single attempt — mostly "Connection Closed"
// from bridge.js's Baileys socket dropping transiently (see bridge/bridge.js
// setInterval leak across reconnects). A single failure used to be final
// and silent. Now a failed delivery goes back to 'pending' for the bridge's
// next poll, up to this many attempts, before being treated as a real,
// permanent failure.
const MAX_OUTBOX_ATTEMPTS = 3

// POST /webhook/bridge/outbox/:id/ack
// Body: { status: 'delivered' } or { status: 'failed', error }
webhook.post('/bridge/outbox/:id/ack', async (c) => {
  const { DB, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const id = parseInt(c.req.param('id'), 10)
  if (!id) return c.json({ error: 'invalid id' }, 400)

  let body: { status?: string; error?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid json' }, 400)
  }

  // Look up send_log_id + transaction_id BEFORE updating, so we can (a)
  // propagate the result to message_list_send_log (Message Lists feature,
  // 2026-08-23) and (b) escalate a permanently-failed Smart Employee
  // transfer back to the transaction + agent group (fix 2026-10-04) — the
  // bridge already treats group_outbox.group_jid as an opaque destination
  // JID regardless of whether it's a group or an individual number, so
  // neither of these needed any change on the bridge.js side.
  const outboxRow = await DB.prepare('SELECT send_log_id, attempts, transaction_id FROM group_outbox WHERE id = ?')
    .bind(id).first<{ send_log_id: number | null; attempts: number; transaction_id: number | null }>()

  if (body.status === 'delivered') {
    await DB.prepare(
      `UPDATE group_outbox SET status='delivered', delivered_at=datetime('now') WHERE id=?`
    ).bind(id).run()
    if (outboxRow?.send_log_id) {
      await applyMessageListAck(DB, outboxRow.send_log_id, 'sent')
    }
  } else {
    const attempts = (outboxRow?.attempts ?? 0) + 1
    if (attempts < MAX_OUTBOX_ATTEMPTS) {
      // Retry: back to 'pending' so the bridge's next poll (every
      // OUTBOX_POLL_INTERVAL_MS, default 15s) picks it up again — most
      // "Connection Closed" failures are a transient socket hiccup that
      // clears up within one or two retries.
      await DB.prepare(
        `UPDATE group_outbox SET status='pending', attempts=?, error=? WHERE id=?`
      ).bind(attempts, body.error || 'unknown error', id).run()
    } else {
      await DB.prepare(
        `UPDATE group_outbox SET status='failed', attempts=?, error=? WHERE id=?`
      ).bind(attempts, body.error || 'unknown error', id).run()
      if (outboxRow?.send_log_id) {
        await applyMessageListAck(DB, outboxRow.send_log_id, 'failed', body.error)
      }
      // Permanently failed AND tied to a Smart Employee transaction: the
      // transaction's own status (e.g. WAITING_HOSTING) and the agent's
      // "✅ تم الرفع." reply already claimed success at enqueue time — if
      // delivery never actually succeeds after retries, that must be
      // surfaced loudly instead of leaving the transaction silently stuck
      // with the supplier having received nothing.
      if (outboxRow?.transaction_id) {
        const tx = await DB.prepare('SELECT transaction_code, conversation_key, status FROM transactions WHERE id = ?')
          .bind(outboxRow.transaction_id).first<{ transaction_code: string; conversation_key: string; status: string }>()
        if (tx && tx.status !== 'NEEDS_REVIEW' && tx.status !== 'CANCELLED' && tx.status !== 'COMPLETED') {
          await transitionTransaction(
            DB, outboxRow.transaction_id, 'NEEDS_REVIEW',
            `فشل تسليم المعاملة للمورد بعد ${attempts} محاولات: ${body.error || 'خطأ غير معروف'}`,
            'system'
          )
          await deliverToConversation(DB, tx.conversation_key, {
            kind: 'text',
            text: `⚠️ تعذّر تسليم معاملة ${tx.transaction_code} للمورد بعد عدة محاولات. يرجى التواصل مع إدارة المنصة لإعادة إرسالها.`
          }).catch(() => {})
        }
      }
    }
  }
  return c.json({ ok: true })
})

// =====================================================================
// Bridge number status self-report (migration 0015, multi-number support).
// Each bridge.js process calls this on every Baileys connection.update
// event (connecting/open/close) so the admin panel's "أرقام الجسر" tab
// shows live-ish status without the Worker ever touching a VPS directly —
// it has no other way to observe a live socket's state. Reuses
// BRIDGE_SECRET (same trust boundary as every other /bridge/* endpoint).
// =====================================================================
webhook.post('/bridge/numbers/:id/status', async (c) => {
  const { DB, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const id = parseInt(c.req.param('id'), 10)
  if (!id) return c.json({ error: 'invalid id' }, 400)

  let body: { status?: string; detail?: string; phone_number?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid json' }, 400)
  }
  const status = body.status
  if (status !== 'connecting' && status !== 'connected' && status !== 'disconnected') {
    return c.json({ error: "status must be 'connecting' | 'connected' | 'disconnected'" }, 400)
  }

  // phone_number is only sent once the bridge process actually knows it
  // (after a successful pairing-code request or on reconnect with an
  // already-linked session) — never overwrite a known number with blank.
  if (body.phone_number) {
    await DB.prepare(
      `UPDATE bridge_numbers SET status=?, status_detail=?, phone_number=?, last_seen_at=datetime('now'), updated_at=datetime('now') WHERE id=?`
    ).bind(status, body.detail || null, body.phone_number, id).run()
  } else {
    await DB.prepare(
      `UPDATE bridge_numbers SET status=?, status_detail=?, last_seen_at=datetime('now'), updated_at=datetime('now') WHERE id=?`
    ).bind(status, body.detail || null, id).run()
  }
  return c.json({ ok: true })
})

// =====================================================================
// Message Lists (قوائم رسائل) — scheduled WhatsApp broadcast lists.
// Cloudflare Pages has no native cron/scheduled-handler support, so this
// endpoint is polled once/minute by the same VPS bridge process (see
// bridge/bridge.js's pollMessageListTick), mirroring the exact pattern
// already used for the Umrah visa periodic checker. Reuses BRIDGE_SECRET
// (same trust boundary as every other /bridge/* endpoint).
// =====================================================================
webhook.get('/message-lists/tick', async (c) => {
  const { DB, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const result = await runDueMessageLists(DB)
  return c.json({ ok: true, ...result })
})

// =====================================================================
// Knowledge Base (قاعدة المعرفة) — periodic analysis tick, requested
// 2026-08-24. Same polling pattern as visa-checks / message-lists: the VPS
// bridge process calls this once every few minutes; it analyzes any
// customer with enough newly-logged conversation messages and purges raw
// text past its retention window (see knowledgeBase.ts for full rationale).
// =====================================================================
webhook.get('/knowledge-base/tick', async (c) => {
  const { DB, GEMINI_API_KEY, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const analyzed = await runDueKnowledgeBaseAnalysis(DB, GEMINI_API_KEY)
  const purged = await purgeOldConversationMessages(DB).catch((err) => {
    console.error('purgeOldConversationMessages failed', err)
    return 0
  })
  return c.json({ ok: true, analyzed, purged_messages: purged })
})

// =====================================================================
// Smart Employee (الموظف الذكي) — follow-up tick, same polling pattern as
// visa-checks/message-lists/knowledge-base above. The VPS bridge process
// calls this once a minute; any transaction follow-up whose due_at has
// passed gets delivered to its target conversation (agent or supplier).
// =====================================================================
webhook.get('/follow-up/tick', async (c) => {
  const { DB, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const result = await runDueFollowUpTasks(DB)
  return c.json({ ok: true, ...result })
})

// =====================================================================
// Group invite-link resolver (migration 0019, requested 2026-10-07) —
// lets an admin/customer paste a WhatsApp group INVITE LINK
// (https://chat.whatsapp.com/<code>) instead of the raw technical JID when
// adding a "group" message-contact.
//
// IMPORTANT design note: each bridge.js PM2 process is a SEPARATE
// WhatsApp number/Baileys socket (see bridge.js's multi-number support
// doc comment) — unlike the visa-checker/render-jobs queues, there is no
// single process that holds every number's socket at once. So, unlike
// render-jobs' exclusive "claim then process" pattern, this queue is
// NON-EXCLUSIVE: EVERY bridge number's process polls the SAME pending
// list and tries the invite code against its OWN socket via
// sock.groupGetInviteInfo(inviteCode) — a read-only call that returns the
// group's metadata (JID, subject) WITHOUT joining, but only succeeds if
// that specific number is ALREADY a member of the group. Whichever number
// succeeds first wins (the result UPDATE is conditioned on
// status='pending' so a slower second success is a harmless no-op). If no
// number succeeds within RESOLVE_TIMEOUT_MINUTES, the job is lazily
// auto-failed the next time anyone polls pending (no cron needed).
// =====================================================================

const GROUP_RESOLVE_TIMEOUT_MIN = 5

webhook.get('/group-resolve-jobs/pending', async (c) => {
  const { DB, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }

  // Lazy timeout sweep: a job still 'pending' after GROUP_RESOLVE_TIMEOUT_MIN
  // means no registered bridge number recognized the invite code (link
  // invalid/expired, or none of our numbers are members of that group).
  await DB.prepare(
    `UPDATE group_resolve_jobs SET status='failed', error='لم يتعرّف أي رقم جسر مفعّل على هذه المجموعة خلال ${GROUP_RESOLVE_TIMEOUT_MIN} دقائق. تأكد أن أحد أرقام الجسر المفعّلة عضو بالفعل في هذه المجموعة وأن الرابط صحيح.', updated_at=datetime('now')
     WHERE status='pending' AND created_at <= datetime('now', '-${GROUP_RESOLVE_TIMEOUT_MIN} minutes')`
  ).run()

  const limit = Math.min(parseInt(c.req.query('limit') || '5', 10) || 5, 20)
  const due = await DB.prepare(
    `SELECT id, invite_code FROM group_resolve_jobs WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`
  ).bind(limit).all<{ id: number; invite_code: string }>()
  return c.json({ jobs: due.results || [] })
})

// POST /webhook/group-resolve-jobs/:id/result
// Body (success): { status: 'resolved', jid, group_name, bridge_number_id }
// Body (this number's attempt failed — NOT a final failure, other numbers
// may still succeed): { status: 'attempt_failed' } — intentionally a no-op
// write (the job just stays 'pending' until timeout or another number
// succeeds); only logged for visibility, no DB write needed.
webhook.post('/group-resolve-jobs/:id/result', async (c) => {
  const { DB, BRIDGE_SECRET } = c.env
  if (!BRIDGE_SECRET || c.req.header('x-bridge-secret') !== BRIDGE_SECRET) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const id = parseInt(c.req.param('id'), 10)
  if (!id) return c.json({ error: 'invalid id' }, 400)

  let body: { status?: string; jid?: string; group_name?: string; bridge_number_id?: number }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid json' }, 400)
  }

  if (body.status === 'resolved') {
    if (!body.jid || !body.bridge_number_id) {
      return c.json({ error: 'jid and bridge_number_id are required when status=resolved' }, 400)
    }
    // Conditioned on status='pending': if another bridge number already
    // won this race (or the timeout sweep above already failed it), this
    // is a harmless no-op rather than overwriting a settled result.
    const result = await DB.prepare(
      `UPDATE group_resolve_jobs SET status='resolved', resolved_jid=?, resolved_group_name=?, resolved_bridge_number_id=?, updated_at=datetime('now')
       WHERE id=? AND status='pending'`
    ).bind(body.jid, body.group_name || null, body.bridge_number_id, id).run()
    return c.json({ ok: true, applied: (result.meta.changes || 0) > 0 })
  }

  if (body.status === 'attempt_failed') {
    // Intentionally no DB write — see doc comment above. Just acknowledge.
    return c.json({ ok: true, applied: false })
  }

  return c.json({ error: `unrecognized status: ${body.status}` }, 400)
})

export default webhook
