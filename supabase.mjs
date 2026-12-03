import { existsSync, readFileSync } from 'node:fs';
import { validatePaymentHistory } from './caption.mjs';

export function loadEnvFile(envPath) {
  if (!existsSync(envPath)) return;
  const raw = readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function getSupabaseConfig() {
  const rawUrl = (process.env.SUPABASE_URL || '').trim();
  const url = rawUrl.replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
  const key = (process.env.SUPABASE_KEY || '').trim();
  if (!url || !key || url.includes('your-project')) {
    throw new Error('Konfigurasi Supabase backend wajib diisi untuk bot grup.');
  }
  let role = '';
  try {
    if (key.startsWith('eyJ')) {
      role = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8')).role;
    }
  } catch { /* Handled by Supabase */ }
  if (role === 'anon' || role === 'authenticated' || key.startsWith('sb_publishable_')) {
    throw new Error('SUPABASE_KEY backend memakai key publik. Ganti dengan service_role atau secret key Supabase.');
  }
  return { url, key };
}

export async function verifyPaymentHistoryAccess() {
  const { url, key } = getSupabaseConfig();
  const res = await fetch(`${url}/rest/v1/history_payments?select=id&deleted_at=is.null&limit=1`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  });
  if (!res.ok) throw new Error(`Supabase verification failed (${res.status}).`);
}

export async function recordPaymentHistory(input, { messageId, receivedAt } = {}) {
  const { url, key } = getSupabaseConfig();
  const receivedDate = receivedAt === undefined ? new Date() : new Date(receivedAt);
  if (!Number.isFinite(receivedDate.getTime())) {
    throw new Error('Waktu penerimaan pembayaran tidak valid.');
  }
  const record = validatePaymentHistory(input, receivedDate);
  if (messageId !== undefined) {
    if (typeof messageId !== 'string' || !messageId || messageId.length > 255) {
      throw new Error('ID pesan WhatsApp tidak valid.');
    }
    record.whatsapp_message_id = messageId;
  }
  const res = await fetch(`${url}/rest/v1/rpc/record_payment_and_settle_waiting`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      p_record: record,
      p_message_id: messageId || null,
      p_received_at: receivedDate.toISOString(),
      p_actor: 'WhatsApp'
    })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase RPC failed (${res.status}): ${text}`);
  }
  return res.json();
}
