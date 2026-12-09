import { createHash } from 'node:crypto';
import { parseBayarCaption } from './caption.mjs';

export function isPrivateChatJid(jid) {
  if (typeof jid !== 'string') return false;
  const trimmed = jid.trim();
  if (!trimmed || trimmed === 'status@broadcast') return false;
  // Mendukung JID nomor telepon (@s.whatsapp.net) dan LID Baileys v7 (@lid); menolak grup (@g.us) & broadcast.
  return /^[0-9]+(?::[0-9]+)?@(?:s\.whatsapp\.net|lid)$/i.test(trimmed);
}

export function isGroupChatJid(jid) {
  return typeof jid === 'string' && /^\d+(?:-\d+)?@g\.us$/i.test(jid.trim());
}

function normalizeOptions(optionsOrGroups) {
  if (optionsOrGroups instanceof Set) {
    return { mode: 'group', allowedGroups: optionsOrGroups };
  }
  return {
    mode: optionsOrGroups?.mode === 'group' ? 'group' : 'private',
    allowedGroups: optionsOrGroups?.allowedGroups instanceof Set ? optionsOrGroups.allowedGroups : new Set()
  };
}

export function paymentFromMessage(message, optionsOrGroups = { mode: 'private' }, now = new Date()) {
  const { mode, allowedGroups } = normalizeOptions(optionsOrGroups);
  const remoteJid = message?.key?.remoteJid;
  if (!remoteJid || message?.key?.fromMe || !message?.key?.id) return null;

  let senderJid;
  let channel;
  if (mode === 'private') {
    if (!isPrivateChatJid(remoteJid)) return null;
    senderJid = message.key.participant || remoteJid;
    channel = 'private';
  } else {
    if (!allowedGroups.has(remoteJid) || !message.key.participant) return null;
    senderJid = message.key.participant;
    channel = 'group';
  }

  let content = message.message;
  // Mendukung pesan sementara (ephemeral); foto sekali lihat (viewOnce) sengaja tidak diproses.
  if (content?.ephemeralMessage) content = content.ephemeralMessage.message;
  const image = content?.imageMessage;
  if (!image || typeof image.caption !== 'string') return null;

  const record = parseBayarCaption(image.caption);
  if (!record) return null;

  const prefix = channel === 'private' ? 'baileys:dm:' : 'baileys:';
  const id = createHash('sha256')
    .update(JSON.stringify([remoteJid, senderJid, message.key.id]))
    .digest('hex');

  return {
    id: prefix + id,
    channel,
    chatJid: remoteJid,
    senderJid,
    group: channel === 'group' ? remoteJid : null,
    record,
    receivedAt: now.toISOString()
  };
}

function entryAllowed(entry, mode, allowedGroups) {
  if (!entry || !entry.id || !entry.record) return false;
  if (entry.channel === 'private' || isPrivateChatJid(entry.chatJid)) {
    return mode === 'private';
  }
  if (entry.group && isGroupChatJid(entry.group)) {
    // Pertahankan antrean grup lama tanpa menghapus diam-diam; tetap proses jika grup masih terdaftar atau mode grup.
    return mode === 'group' ? allowedGroups.has(entry.group) : allowedGroups.has(entry.group);
  }
  return false;
}

export function paymentQueue({
  store,
  mode = 'private',
  allowedGroups = new Set(),
  savePayment,
  onResult = () => {}
}) {
  let running = false;
  let accepting = Promise.resolve();
  let working = Promise.resolve();
  let closed = false;

  async function enqueue(entry) {
    if (closed) throw new Error('Antrean sedang ditutup.');
    const operation = accepting.then(async () => {
      if (!entryAllowed(entry, mode, allowedGroups)) return false;
      if (store.data.pending.some(item => item.id === entry.id)) return false;
      store.data.pending.push(entry);
      await store.persist();
      return true;
    });
    accepting = operation;
    return operation;
  }

  function drain() {
    if (closed || running) return working;
    running = true;
    working = (async () => {
      try {
        await accepting;
        for (const entry of [...store.data.pending]) {
          if (closed) break;
          if (!entryAllowed(entry, mode, allowedGroups)) continue;
          let payment;
          try {
            payment = await savePayment(entry.record, {
              messageId: entry.id,
              receivedAt: entry.receivedAt
            });
          } catch {
            onResult('retry');
            break;
          }
          store.data.pending = store.data.pending.filter(item => item.id !== entry.id);
          await store.persist();
          if (!payment) {
            onResult('duplicate');
          } else if (payment.ambiguous_match || payment.needs_admin_review) {
            onResult('ambiguous');
          } else {
            onResult('saved');
          }
        }
      } finally {
        running = false;
      }
    })();
    return working;
  }

  async function close() {
    closed = true;
    await accepting;
    await working;
    await store.flush();
  }

  return {
    enqueue,
    drain,
    close,
    size: () => store.data.pending.length
  };
}
