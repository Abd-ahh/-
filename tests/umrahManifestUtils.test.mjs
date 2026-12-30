import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyUmrahDays, normalizeUmrahName } from '../src/lib/umrahManifestUtils.ts'

test('Umrah day classifications respect all requested boundaries', () => {
  assert.equal(classifyUmrahDays(1), 'normal')
  assert.equal(classifyUmrahDays(79), 'normal')
  assert.equal(classifyUmrahDays(80), 'danger')
  assert.equal(classifyUmrahDays(86), 'danger')
  assert.equal(classifyUmrahDays(87), 'critical')
  assert.equal(classifyUmrahDays(89), 'critical')
  assert.equal(classifyUmrahDays(90), 'emergency')
  assert.equal(classifyUmrahDays(120), 'emergency')
})

test('Umrah name normalization removes Arabic diacritics and normalizes common forms', () => {
  assert.equal(normalizeUmrahName('أَحْمَد  مُحَمَّد'), normalizeUmrahName('احمد محمد'))
  assert.equal(normalizeUmrahName('علي'), normalizeUmrahName('على'))
})

test('Umrah day classification rejects invalid values', () => {
  assert.throws(() => classifyUmrahDays(-1))
  assert.throws(() => classifyUmrahDays(2.5))
})
