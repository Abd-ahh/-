import test from 'node:test'
import assert from 'node:assert/strict'
import { extractGroupParticipantJids } from '../bridge/groupParticipantJids.mjs'

test('includes explicit phone number exposed beside a participant LID', () => {
  assert.deepEqual(
    extractGroupParticipantJids([
      { id: '123456789012345@lid', phoneNumber: '96771111111@s.whatsapp.net' }
    ]),
    ['123456789012345@lid', '96771111111@s.whatsapp.net']
  )
})

test('normalizes device-scoped JIDs and digit-only phone numbers', () => {
  assert.deepEqual(
    extractGroupParticipantJids([
      { id: '96770000000:12@s.whatsapp.net' },
      { id: '96772222222' }
    ]),
    ['96770000000@s.whatsapp.net', '96772222222@s.whatsapp.net']
  )
})

test('does not guess a phone number from an unknown LID', () => {
  assert.deepEqual(
    extractGroupParticipantJids([{ id: '123456789012345@lid' }]),
    ['123456789012345@lid']
  )
})
