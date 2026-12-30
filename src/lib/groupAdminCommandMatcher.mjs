export function isGroupAdminCrudCommand(value) {
  const text = String(value).trim()
  return /^(?:الوكلاء|الموردون|(?:إضافة|تعديل|تفعيل|تعطيل|حذف) (?:وكيل|مورد) .+|تأكيد الحذف|إلغاء|رجوع|قائمة الإدارة)$/.test(text)
}
