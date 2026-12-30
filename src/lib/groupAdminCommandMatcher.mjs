export function isGroupAdminCrudCommand(value) {
  const text = String(value).trim()
  return /^(?:الوكلاء|الموردون|قائمة الإدارة|رجوع|إلغاء|تأكيد الحذف)$/.test(text) ||
    /^(?:إضافة) (?:وكيل|مورد) [^|\s](?:.*)$/.test(text) ||
    /^تعديل (?:وكيل|مورد) [1-9]\d* .+$/.test(text) ||
    /^(?:تفعيل|تعطيل|حذف|إصدار رمز ربط) (?:وكيل|مورد) [1-9]\d*$/.test(text)
}
