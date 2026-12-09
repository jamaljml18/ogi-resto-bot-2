import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { lockWorker } from './process-lock.mjs';
import { createInterface } from 'node:readline/promises';
import { pairingPhone, codeRequester } from './phone-pairing.mjs';
import { pairingPage } from './pairing.mjs';
import { botConfig, normalizeDigits } from './config.mjs';
import { encryptedStore } from './store.mjs';
import { authState } from './auth.mjs';
import { isPrivateChatJid, paymentFromMessage, paymentQueue } from './payments.mjs';
import { loadEnvFile, verifyPaymentHistoryAccess, recordPaymentHistory } from './supabase.mjs';

const botDir = dirname(fileURLToPath(import.meta.url));
const backendDir = join(dirname(botDir), 'backend');
loadEnvFile(join(botDir, '.env'));
loadEnvFile(join(backendDir, '.env'));

async function main() {
  const listGroups = process.argv.includes('--list-groups');
  const check = process.argv.includes('--check');
  const forceQr =
    process.argv.includes('--qr') ||
    String(process.env.WA_BOT_PAIRING_METHOD || '').trim().toLowerCase() === 'qr';
  const useCode = !forceQr;
  const config = botConfig(process.env, { listGroups: listGroups || check, backendDir: botDir });
  if (check) {
    console.log('[Bot] Konfigurasi terenkripsi valid.');
    console.log('[Bot] Mode: ' + config.mode);
    console.log('[Bot] Aktif: ' + (config.enabled ? 'ya' : 'belum'));
    if (config.mode === 'private') {
      console.log('[Bot] Nomor tujuan chat pribadi: +' + config.targetPhone);
    } else {
      console.log('[Bot] Grup yang diizinkan: ' + config.groups.size);
    }
    console.log('[Bot] Pemeriksaan ini tidak menghubungkan WhatsApp atau menulis pembayaran.');
    return;
  }

  const stateDir = join(botDir, '.state');
  const release = await lockWorker(stateDir);
  let store, queue, socket, retryTimer, drainTimer, pairing;
  let stopping = false, attempts = 0, listed = false;
  let phone;
  const metadata = new Map();

  async function stop(message, code = 0) {
    if (stopping) return;
    stopping = true;
    clearTimeout(retryTimer);
    clearInterval(drainTimer);
    socket?.ev.removeAllListeners('messages.upsert');
    socket?.ev.removeAllListeners('connection.update');
    socket?.ev.removeAllListeners('creds.update');
    socket?.end(new Error('Bot stopped'));
    try {
      await queue?.close();
      await store?.flush();
      await pairing?.close();
    } catch {
      code = 1;
      console.error('[Bot] Ada data antrean/sesi yang belum berhasil ditulis. Periksa disk sebelum memulai ulang.');
    }
    await release().catch(() => {});
    if (message) console.log('[Bot] ' + message);
    process.exit(code);
  }
  const fatal = message => stop(message, 1);
  process.once('SIGINT', () => { void stop('Bot dihentikan. Antrean tersimpan.'); });
  process.once('SIGTERM', () => { void stop('Bot dihentikan. Antrean tersimpan.'); });

  try {
    const baileys = await import('@whiskeysockets/baileys');
    const {
      default: makeWASocket,
      BufferJSON,
      initAuthCreds,
      proto,
      makeCacheableSignalKeyStore,
      DisconnectReason,
      Browsers,
      fetchLatestWaWebVersion,
      fetchLatestBaileysVersion
    } = baileys;
    const { default: pino } = await import('pino');
    const { default: qrCode } = await import('qrcode-terminal');
    const logger = pino({ level: 'silent' });

    let cachedWaVersion = null;
    async function resolveWaVersion() {
      const override = String(process.env.WA_BOT_WA_VERSION || '').trim();
      if (override) {
        const parts = override.split('.').map(n => Number.parseInt(n, 10));
        if (parts.length === 3 && parts.every(n => Number.isFinite(n) && n >= 0)) {
          return parts;
        }
      }
      if (cachedWaVersion) return cachedWaVersion;
      for (const fetcher of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
        if (typeof fetcher !== 'function') continue;
        try {
          const res = await fetcher();
          if (Array.isArray(res?.version) && res.version.length === 3) {
            cachedWaVersion = res.version;
            console.log('[Bot] Versi WhatsApp Web aktif: ' + cachedWaVersion.join('.'));
            return cachedWaVersion;
          }
        } catch {
          // Lanjut ke fallback berikutnya jika sumber versi tidak terjangkau.
        }
      }
      console.warn('[Bot] Gagal mengambil versi WhatsApp Web terbaru; memakai versi bawaan Baileys.');
      return undefined;
    }

    store = await encryptedStore(join(stateDir, 'runtime.enc'), config.key, {
      stringify: value => JSON.stringify(value, BufferJSON.replacer),
      parse: value => JSON.parse(value, BufferJSON.reviver)
    });

    if (process.argv.includes('--reset-session')) {
      if (!listGroups && !process.argv.includes('--confirm-reset')) {
        throw new Error('Penautan ulang hanya tersedia melalui npm.cmd run pair (atau --reset-session --confirm-reset).');
      }
      store.data.auth = { creds: null, keys: {} };
      await store.persist();
    }

    const auth = await authState(store, { initAuthCreds, proto });
    if (useCode && !auth.state.creds.registered) {
      let rawPhone = config.targetPhone || '';
      if (process.stdin.isTTY) {
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const hint = config.targetPhone
            ? ` [Enter untuk ${config.targetPhone}]`
            : '';
          const answer = await prompt.question(`[Bot] Nomor WhatsApp bot${hint}: `);
          if (answer.trim()) rawPhone = answer.trim();
        } finally {
          prompt.close();
        }
      }
      phone = pairingPhone(rawPhone);
      console.log('[Bot] Mode tautan: KODE PAIRING (tanpa QR) untuk nomor +' + phone + '.');
      console.log('[Bot] Di HP, buka WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon saja.');
    }
    if (!useCode) {
      pairing = await pairingPage();
      console.log('[Bot] Buka halaman QR di browser komputer ini: ' + pairing.url);
    }

    if (!listGroups) {
      await verifyPaymentHistoryAccess();
      queue = paymentQueue({
        store,
        mode: config.mode,
        allowedGroups: config.groups,
        savePayment: (record, options) => recordPaymentHistory(record, options),
        onResult: result => {
          const text = {
            saved: 'Pembayaran tercatat (catatan: foto/caption belum merupakan verifikasi mutasi bank).',
            duplicate: 'Pesan duplikat dilewati.',
            ambiguous: 'Pembayaran tercatat, tetapi pencocokan pesanan ambigu — perlu peninjauan admin.',
            retry: 'Database belum tersedia; pembayaran tetap di antrean untuk dicoba ulang.'
          };
          console.log('[Bot] ' + (text[result] || result));
        }
      });
      if (config.mode === 'private') {
        console.log('[Bot] Menjalankan mode CHAT PRIBADI untuk nomor +' + config.targetPhone + '. Pesan grup diabaikan.');
      } else {
        console.log('[Bot] Menjalankan mode GRUP untuk ' + config.groups.size + ' grup. Tidak mengirim balasan.');
      }
      console.log('[Bot] Antrean tertunda tersimpan: ' + queue.size());
      drainTimer = setInterval(() => {
        void queue.drain().catch(() => fatal('Penyimpanan antrean gagal.'));
      }, 5000);
    }

    async function connect() {
      if (stopping) return;
      const waVersion = await resolveWaVersion();
      socket = makeWASocket({
        ...(waVersion ? { version: waVersion } : {}),
        browser: Browsers.ubuntu('Chrome'),
        logger,
        auth: {
          creds: auth.state.creds,
          keys: makeCacheableSignalKeyStore(auth.state.keys, logger)
        },
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        shouldIgnoreJid: jid => {
          if (listGroups) return true;
          return config.mode === 'private'
            ? !isPrivateChatJid(jid)
            : !config.groups.has(jid);
        },
        cachedGroupMetadata: async jid => metadata.get(jid)
      });

      const current = socket;
      const requestCode = phone
        ? codeRequester({
            socket: current,
            phone,
            registered: () => auth.state.creds.registered,
            onCode: code => {
              if (stopping || current !== socket) return;
              console.log('[Bot] Kode penautan: ' + code.slice(0, 4) + '-' + code.slice(4));
              console.log('[Bot] Masukkan kode ini di WhatsApp HP. Kode bukan SMS/OTP; jangan bagikan.');
            },
            onError: status => {
              if (stopping || current !== socket) return;
              void fatal(
                'Permintaan kode penautan gagal (status ' +
                  (Number.isInteger(status) ? status : 'tidak tersedia') +
                  '). Periksa koneksi dan coba kembali.'
              );
            }
          })
        : null;

      current.ev.on('creds.update', () => {
        void auth.saveCreds().catch(() => fatal('Penyimpanan sesi gagal. Bot dihentikan.'));
      });

      if (!listGroups) {
        current.ev.on('messages.upsert', event => {
          if (stopping || event.type !== 'notify') return;
          for (const message of event.messages || []) {
            let entry;
            try {
              entry = paymentFromMessage(message, {
                mode: config.mode,
                allowedGroups: config.groups
              });
            } catch {
              console.log('[Bot] Caption pembayaran tidak valid. Gunakan 4 baris: /bayar, nama, perusahaan, divisi.');
              continue;
            }
            if (!entry) continue;
            void queue
              .enqueue(entry)
              .then(() => queue.drain())
              .catch(() => fatal('Pembayaran gagal ditulis ke antrean lokal. Periksa penyimpanan.'));
          }
        });
      }

      current.ev.on('connection.update', update => {
        if (stopping || current !== socket) return;
        if (requestCode) void requestCode(update);
        if (update.qr && !useCode) {
          pairing.update(update.qr);
          console.log('[Bot] Pindai QR di terminal melalui WhatsApp nomor +' + config.targetPhone + ' > Perangkat tertaut.');
          qrCode.generate(update.qr, { small: true });
        }
        if (update.connection === 'open') {
          pairing?.clear();
          attempts = 0;
          console.log('[Bot] WhatsApp terhubung.');

          if (config.mode === 'private' && !listGroups) {
            const linkedDigits = normalizeDigits((current.user?.id || '').split(':')[0]);
            if (linkedDigits && linkedDigits !== config.targetPhone) {
              console.warn(
                `[Bot] PERINGATAN: Akun tertaut (+${linkedDigits}) berbeda dari WA_BOT_TARGET_PHONE (+${config.targetPhone}). Tautkan ulang jika perlu.`
              );
            } else {
              console.log('[Bot] Akun chat pribadi terverifikasi. Menunggu foto bukti transfer dengan caption /bayar.');
            }
            void queue.drain().catch(() => fatal('Gagal memproses antrean tersimpan.'));
            return;
          }

          void current
            .groupFetchAllParticipating()
            .then(async groups => {
              if (stopping || current !== socket) return;
              for (const [id, group] of Object.entries(groups)) metadata.set(id, group);
              if (listGroups && !listed) {
                listed = true;
                console.log('[Bot] Daftar grup tersedia:');
                for (const [id, group] of Object.entries(groups)) console.log(id + '  ' + group.subject);
                await stop('Daftar grup selesai. Sesi siap dipakai pada proses bot.');
              } else if (!listGroups) {
                const absent = [...config.groups].filter(id => !groups[id]);
                if (absent.length) {
                  return fatal('Nomor bot belum menjadi anggota seluruh grup yang dipilih.');
                }
                console.log('[Bot] Grup tujuan sudah diverifikasi. Menunggu foto dengan caption /bayar.');
                await queue.drain();
              }
            })
            .catch(() => {
              if (!stopping && current === socket) {
                void fatal('Tidak dapat memeriksa grup atau memuat antrean. Jalankan ulang bot.');
              }
            });
        }
        if (update.connection === 'close') {
          pairing?.clear();
          current.ev.removeAllListeners('messages.upsert');
          current.ev.removeAllListeners('connection.update');
          current.ev.removeAllListeners('creds.update');
          const status = update.lastDisconnect?.error?.output?.statusCode;
          if (status === DisconnectReason.loggedOut) {
            return void fatal('Sesi WhatsApp telah keluar. Hapus sesi secara aman dan tautkan ulang.');
          }
          if (status === 405) {
            cachedWaVersion = null;
          }
          attempts += 1;
          const delay = Math.min(30000, 1500 * attempts);
          console.log(`[Bot] Koneksi terputus (status ${status || 'unknown'}). Menyambung ulang dalam ${delay}ms...`);
          if (status === 405 && attempts >= 3) {
            console.log('[Bot] Tip: jika status 405 tetap berulang setelah pembaruan versi, tautkan ulang sesi atau periksa apakah nomor bot terblokir/sesi lama rusak.');
          }
          retryTimer = setTimeout(() => { void connect(); }, delay);
        }
      });
    }

    await connect();
  } catch (error) {
    await fatal(error?.message || 'Bot gagal dijalankan.');
  }
}

void main();
