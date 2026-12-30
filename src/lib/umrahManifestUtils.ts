export function normalizeUmrahName(name: string): string {
  return name.normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670ـ]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function classifyUmrahDays(days: number): 'normal' | 'danger' | 'critical' | 'emergency' {
  if (!Number.isInteger(days) || days < 0) throw new Error('days must be a non-negative integer')
  if (days >= 90) return 'emergency'
  if (days >= 87) return 'critical'
  if (days >= 80) return 'danger'
  return 'normal'
}
