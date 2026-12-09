export const DEFAULT_TARGET_PHONE = '6285181700991';

export function normalizeDigits(value) {
  return String(value || '').replace(/\D+/g, '');
}

export function botConfig(env, { listGroups = false, backendDir } = {}) {
  const rawMode = String(env.WA_BOT_MODE || '').trim().toLowerCase();
  const usesLegacyGroupEnv =
    !rawMode && env.WA_BOT_ENABLED === undefined && env.WA_GROUP_BOT_ENABLED !== undefined;
  const mode = rawMode === 'group' || usesLegacyGroupEnv ? 'group' : 'private';

  const key = (env.WA_BOT_SESSION_KEY || env.WA_GROUP_BOT_SESSION_KEY || '').trim();
  if (!/^[a-f0-9]{64}$/i.test(key)) {
    throw new Error('WA_BOT_SESSION_KEY (atau WA_GROUP_BOT_SESSION_KEY) harus berisi 64 karakter hex acak.');
  }

  const enabled =
    env.WA_BOT_ENABLED === 'true' ||
    (env.WA_BOT_ENABLED === undefined && env.WA_GROUP_BOT_ENABLED === 'true');

  const targetPhone = normalizeDigits(env.WA_BOT_TARGET_PHONE || DEFAULT_TARGET_PHONE);
  if (mode === 'private' && (targetPhone.length < 10 || targetPhone.length > 15)) {
    throw new Error('WA_BOT_TARGET_PHONE tidak valid. Gunakan format internasional tanpa +, contoh 6285181700991.');
  }

  const groups = new Set(
    (env.WA_GROUP_BOT_ALLOWED_GROUPS || '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)
  );
  for (const id of groups) {
    if (!/^\d+(?:-\d+)?@g\.us$/.test(id)) {
      throw new Error('ID grup tidak valid. Salin ID dari npm.cmd run groups.');
    }
  }

  if (!listGroups && !enabled) {
    throw new Error('Bot belum aktif. Isi WA_BOT_ENABLED=true (atau WA_GROUP_BOT_ENABLED=true) di whatsapp-bot/.env.');
  }
  if (!listGroups && mode === 'group' && !groups.size) {
    throw new Error('Mode grup memerlukan WA_GROUP_BOT_ALLOWED_GROUPS.');
  }
  if (!listGroups && (!env.SUPABASE_URL || !env.SUPABASE_KEY)) {
    throw new Error('Konfigurasi Supabase backend wajib diisi untuk bot WhatsApp.');
  }

  return { mode, key, groups, targetPhone, enabled, backendDir };
}
