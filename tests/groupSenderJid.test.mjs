import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveGroupSenderJid } from '../bridge/groupSenderJid.mjs'

test('prefers explicit PN alternate when participant is a LID', () => {
  assert.equal(
    resolveGroupSenderJid({
      participant: '123456789012345@lid',
      participantAlt: '96771111111@s.whatsapp.net'
    }),
    '96771111111@s.whatsapp.net'
  )
})

test('prefers explicit senderPn over LID participant', () => {
  assert.equal(
    resolveGroupSenderJid({
      participant: '123456789012345@lid',
      senderPn: '96772222222@s.whatsapp.net'
    }),
    '96772222222@s.whatsapp.net'
  )
})

test('keeps LID when no phone identity is explicitly available', () => {
  assert.equal(
    resolveGroupSenderJid({ participant: '123456789012345@lid' }),
    '123456789012345@lid'
  )
})

test('normalizes device-scoped PN identifiers', () => {
  assert.equal(
    resolveGroupSenderJid({ participant: '96773333333:4@s.whatsapp.net' }),
    '96773333333@s.whatsapp.net'
  )
})
