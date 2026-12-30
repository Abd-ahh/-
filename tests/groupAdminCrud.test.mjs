import test from 'node:test'
import assert from 'node:assert/strict'
import { isGroupAdminCrudCommand } from '../src/lib/groupAdminCommandMatcher.mjs'

test('accepts list and navigation commands', () => {
  for (const command of ['الوكلاء', 'الموردون', 'قائمة الإدارة', 'رجوع', 'إلغاء', 'تأكيد الحذف']) {
    assert.equal(isGroupAdminCrudCommand(command), true, command)
  }
})

test('accepts CRUD commands with their arguments', () => {
  for (const command of [
    'إضافة وكيل أحمد | 96770000000',
    'إضافة مورد شركة التوريد | 96771111111',
    'تعديل وكيل 12 أحمد محمد | 96772222222',
    'تعديل مورد 5 المورد الجديد | 96773333333',
    'تفعيل وكيل 12',
    'تعطيل وكيل 12',
    'تفعيل مورد 5',
    'تعطيل مورد 5',
    'حذف وكيل 12',
    'حذف مورد 5',
    'إصدار رمز ربط وكيل 12',
    'إصدار رمز ربط مورد 5'
  ]) {
    assert.equal(isGroupAdminCrudCommand(command), true, command)
  }
})

test('rejects unrelated, incomplete, and malformed commands', () => {
  for (const command of [
    '', 'مرحبا', 'إضافة وكيل', 'إضافة مورد', 'تعديل وكيل',
    'تفعيل وكيل', 'حذف مورد', 'حذف وكيل abc', 'حذف وكيل 0', 'تعديل وكيل abc أحمد', 'إضافة وكيل', 'إضافة وكيل | 96770000000', 'الوكلاء الآن',
    'منح صلاحية 96770000000 agent.add', 'إصدار رمز ربط وكيل', 'إصدار رمز ربط وكيل 0'
  ]) {
    assert.equal(isGroupAdminCrudCommand(command), false, command)
  }
})

test('trims surrounding whitespace', () => {
  assert.equal(isGroupAdminCrudCommand('  إضافة وكيل أحمد | 96770000000  '), true)
})
