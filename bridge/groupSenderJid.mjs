// Resolve the sender identity using only explicit Baileys alternate identifiers.
// Prefer a phone-number JID so it matches manager/delegate records stored as PN.
// If Baileys supplies only a LID, preserve it; never derive a phone number from it.
function normalizeJid(jid) {
  return typeof jid === 'string' && jid.trim()
    ? jid.trim().replace(/:\\d+@/, '@')
    : null
}

export function resolveGroupSenderJid(key = {}) {
  const candidates = [
    key.senderPn,
    key.participant,
    key.participantAlt
  ].map(normalizeJid).filter(Boolean)
  return candidates.find(jid => jid.endsWith('@s.whatsapp.net'))
    || candidates[0]
    || normalizeJid(key.remoteJid)
}
