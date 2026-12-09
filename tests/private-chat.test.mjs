import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botConfig } from '../config.mjs';
import { encryptedStore } from '../store.mjs';
import { isPrivateChatJid, paymentFromMessage, paymentQueue } from '../payments.mjs';

const VALID_KEY = 'a'.repeat(64);

function makeImageMsg({ remoteJid, id = 'msg-1', fromMe = false, caption = '/bayar\nBudi Santoso\nPT BMT\nIT', participant }) {
  return {
    key: { remoteJid, id, fromMe, ...(participant ? { participant } : {}) },
    message: { imageMessage: { caption } }
  };
}

test('Private mode config validates target phone without requiring group IDs', () => {
  const cfg = botConfig({
    WA_BOT_MODE: 'private',
    WA_BOT_ENABLED: 'true',
    WA_BOT_TARGET_PHONE: '+62 851-8170-0991',
    WA_BOT_SESSION_KEY: VALID_KEY,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_KEY: 'service-role-placeholder'
  });
  assert.equal(cfg.mode, 'private');
  assert.equal(cfg.targetPhone, '6285181700991');
  assert.equal(cfg.groups.size, 0);
});

test('Private chat parser accepts @s.whatsapp.net and @lid, normalizes company aliases and case', () => {
  assert.equal(isPrivateChatJid('6281234567890@s.whatsapp.net'), true);
  assert.equal(isPrivateChatJid('198765432109876@lid'), true);
  assert.equal(isPrivateChatJid('120363012345678901@g.us'), false);
  assert.equal(isPrivateChatJid('status@broadcast'), false);

  const dm = paymentFromMessage(
    makeImageMsg({
      remoteJid: '6281234567890@s.whatsapp.net',
      id: 'm1',
      caption: '  /BAYAR  \nBudi Santoso\npt bright mobile telecommunication\nIT'
    }),
    { mode: 'private' }
  );
  assert.ok(dm);
  assert.equal(dm.channel, 'private');
  assert.equal(dm.record.user_name, 'Budi Santoso');
  assert.equal(dm.record.company, 'PT BMT');
  assert.equal(dm.record.division, 'IT');
  assert.match(dm.id, /^baileys:dm:[a-f0-9]{64}$/);

  const lid = paymentFromMessage(
    makeImageMsg({
      remoteJid: '198765432109876@lid',
      id: 'm2',
      caption: '/bayar\nSiti Rahma\nPT. BMT\nHR'
    }),
    { mode: 'private' }
  );
  assert.ok(lid);
  assert.equal(lid.channel, 'private');
  assert.equal(lid.record.company, 'PT BMT');
});

test('Private mode ignores group messages, fromMe, text-only messages, and rejects non-4-line captions', () => {
  // Group ignored in private mode
  assert.equal(
    paymentFromMessage(
      makeImageMsg({ remoteJid: '120363012345678901@g.us', participant: '62811@s.whatsapp.net', id: 'g1' }),
      { mode: 'private' }
    ),
    null
  );

  // Own message ignored
  assert.equal(
    paymentFromMessage(
      makeImageMsg({ remoteJid: '6281234567890@s.whatsapp.net', fromMe: true, id: 'self1' }),
      { mode: 'private' }
    ),
    null
  );

  // Text without photo ignored
  assert.equal(
    paymentFromMessage(
      { key: { remoteJid: '6281234567890@s.whatsapp.net', id: 'txt1', fromMe: false }, message: { conversation: '/bayar\nBudi\nPT BMT\nIT' } },
      { mode: 'private' }
    ),
    null
  );

  // Fewer or more than 4 lines throws validation error
  assert.throws(() =>
    paymentFromMessage(
      makeImageMsg({ remoteJid: '6281234567890@s.whatsapp.net', id: 'bad3', caption: '/bayar\nBudi\nPT BMT' }),
      { mode: 'private' }
    )
  );
  assert.throws(() =>
    paymentFromMessage(
      makeImageMsg({ remoteJid: '6281234567890@s.whatsapp.net', id: 'bad5', caption: '/bayar\nBudi\nPT BMT\nIT\nORD-123' }),
      { mode: 'private' }
    )
  );
});

test('Queue handles deduplication, retry on DB failure, restart persistence, ambiguous review, and preserves legacy group queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ogi-wa-v6-'));
  try {
    const file = join(dir, 'runtime.enc');
    let store = await encryptedStore(file, VALID_KEY);
    // Simulate legacy group entry already pending before switching to private mode
    store.data.pending.push({
      id: 'baileys:legacy-group-item',
      group: '120363012345678901@g.us',
      record: { user_name: 'Legacy', company: 'PT BMT', division: 'GA' },
      receivedAt: new Date().toISOString()
    });
    await store.persist();

    const entry = paymentFromMessage(
      makeImageMsg({ remoteJid: '6281234567890@s.whatsapp.net', id: 'dm-retry-1' }),
      { mode: 'private' }
    );

    const results = [];
    let shouldFail = true;
    let queue = paymentQueue({
      store,
      mode: 'private',
      savePayment: async () => {
        if (shouldFail) throw new Error('DB offline');
        return { id: 10, ambiguous_match: true, needs_admin_review: true };
      },
      onResult: r => results.push(r)
    });

    assert.equal(await queue.enqueue(entry), true);
    assert.equal(await queue.enqueue(entry), false); // duplicate skipped
    await queue.drain();
    assert.deepEqual(results, ['retry']);
    await queue.close();

    // Restart with persisted encrypted queue
    store = await encryptedStore(file, VALID_KEY);
    assert.equal(store.data.pending.length, 2); // legacy group item + private retry item preserved!
    shouldFail = false;
    queue = paymentQueue({
      store,
      mode: 'private',
      savePayment: async () => ({ id: 10, ambiguous_match: true, needs_admin_review: true }),
      onResult: r => results.push(r)
    });
    await queue.drain();
    assert.deepEqual(results, ['retry', 'ambiguous']);
    // Legacy group item is NOT silently deleted when switching to private mode
    assert.equal(store.data.pending.length, 1);
    assert.equal(store.data.pending[0].id, 'baileys:legacy-group-item');
    await queue.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
