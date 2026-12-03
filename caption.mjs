export function normalizeCompany(value) {
  const company = String(value || '').trim().replace(/\s+/g, ' ');
  return /^pt\.? (?:bmt|bright mobile (?:telecommunication|telecommuncation|telecommunications))$/i.test(company)
    ? 'PT BMT'
    : company;
}

export function jakartaDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const part = type => parts.find(item => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function validatePaymentHistory(body = {}, now = new Date()) {
  const record = {};
  for (const [field, label] of [['user_name', 'Nama'], ['company', 'Perusahaan'], ['division', 'Divisi']]) {
    const value = body?.[field];
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 255) {
      const error = new Error(`${label} wajib diisi, maksimal 255 karakter.`);
      error.status = 400;
      throw error;
    }
    record[field] = field === 'company' ? normalizeCompany(value) : value.trim();
  }
  record.payment_date = jakartaDate(now);
  return record;
}

export function parseBayarCaption(caption) {
  if (typeof caption !== 'string') return null;
  const lines = caption.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0]?.toLowerCase() !== '/bayar') return null;
  if (lines.length !== 4) {
    const error = new Error('Format caption: /bayar, nama, perusahaan, divisi; masing-masing satu baris.');
    error.status = 400;
    throw error;
  }
  const record = validatePaymentHistory({ user_name: lines[1], company: lines[2], division: lines[3] });
  return { user_name: record.user_name, company: record.company, division: record.division };
}
