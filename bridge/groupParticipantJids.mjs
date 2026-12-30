// Extract only identifiers that Baileys explicitly exposes for a group participant.
// In versions/accounts that expose phoneNumber alongside a LID, include that
// verified phone JID so permission checks can compare it to the requested PN.
// Unknown LIDs are deliberately kept as LIDs; never infer a phone number from them.
export function extractGroupParticipantJids(participants = []) {
  const values = new Set()
  for (const participant of participants) {
    if (!participant || typeof participant !== 'object') continue
    for (const value of [participant.id, participant.phoneNumber, participant.lid]) {
      if (typeof value !== 'string' || !value.trim()) continue
      const jid = value.trim()
      if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) {
        values.add(jid.replace(/:\\d+@/, '@'))
      } else if (/^\\+?\\d{7,15}$/.test(jid)) {
        values.add(jid.replace(/^\\+/, '') + '@s.whatsapp.net')
      }
    }
  }
  return [...values]
}
