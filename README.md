# Ogi Resto WhatsApp Payment Bot (v6 — Baileys Private Chat)

Worker independen berbasis **Node.js 22+ & Baileys v7** (`@whiskeysockets/baileys`) untuk menerima konfirmasi bukti transfer pelanggan melalui **chat pribadi WhatsApp** ke nomor **`+62 851-8170-0991`** (juga tetap mendukung mode grup lama bila diperlukan). Bot membaca foto bukti transfer dengan caption format 4 baris `/bayar`, menyimpannya secara aman di antrean terenkripsi lokal, lalu mencatat & melunasi pesanan Cash/Transfer secara atomik ke **Supabase PostgreSQL**.

> Bot menggunakan mekanisme **Perangkat Tertaut** WhatsApp (*linked device*) dengan default **Kode Pairing 8 Digit (tanpa QR)** dan pengambilan versi protokol WhatsApp Web otomatis. Bot ini **tidak** menggunakan Meta Cloud API berbayar dan berjalan senyap (*silent listener*) tanpa membalas chat pelanggan.

---

## 1. Arsitektur & Alur Pemrosesan

```text
Pelanggan mengirim foto bukti transfer + caption 4 baris (/bayar)
        |
   Chat Pribadi ke +62 851-8170-0991 (@s.whatsapp.net / Baileys v7 @lid)
        |
   worker.mjs (Baileys socket + auto-fetch latest WA Web version)
        |
   payments.mjs + caption.mjs
     - Abaikan pesan dari bot sendiri (fromMe), pesan grup (@g.us), teks tanpa foto,
       foto view-once, dan caption tidak tepat 4 baris
     - Validasi 4 baris & normalisasi alias perusahaan -> PT BMT (case-insensitive)
        |
   store.mjs (antrean tahan restart terenkripsi AES-256-GCM di .state/runtime.enc)
        |
   supabase.mjs (POST /rest/v1/rpc/record_payment_and_settle_waiting)
        |
   PostgreSQL (1 transaksi atomik):
     1. Insert ke history_payments (deduplikasi via whatsapp_message_id)
     2. Cari waiting_payments yang cocok (nama + perusahaan + divisi, created_at <= waktu pesan)
        - Tepat 1 cocok  -> pindahkan waiting_payments -> orders (status: paid), tautkan customer_id
        - > 1 cocok      -> tandai ambiguous_match / needs_admin_review (tidak melunasi otomatis)
        - 0 cocok        -> tetap tercatat di history_payments (misal transfer kasbon / manual)
```

### Batas Validasi Penting
- **Mandiri dari Backend Rust**: Bot hanya memerlukan koneksi HTTPS keluar ke Supabase (tidak memanggil API backend atau tunnel lokal).
- **Foto tidak diunduh ke disk**: Bot hanya memeriksa keberadaan `imageMessage` dan membaca teks caption.
- **Bukan verifikasi mutasi bank**: Pencatatan foto & caption bukan integrasi mutasi rekening bank; verifikasi uang masuk tetap diperiksa oleh admin.
- **Pelunasan Kasbon Bulanan**: Tetap dikonfirmasi oleh admin melalui portal `/ogi` sesuai aturan kasbon yang berjalan.

---

## 2. Struktur Modul

| Berkas | Tanggung Jawab Teknis |
| --- | --- |
| `worker.mjs` | Entry point worker, resolusi versi WhatsApp Web terbaru (`fetchLatestWaWebVersion` / `fetchLatestBaileysVersion` + pemulihan otomatis `status 405`), koneksi Baileys (`Browsers.ubuntu('Chrome')`), mode pairing kode 8 digit default, CLI flags (`--check`, `--pairing-code`, `--qr`, `--reset-session`, `--confirm-reset`, `--list-groups`). |
| `config.mjs` | Validasi konfigurasi `.env` lokal (`WA_BOT_MODE=private` / `group`, `WA_BOT_ENABLED`, `WA_BOT_TARGET_PHONE`, `WA_BOT_SESSION_KEY` 64-hex) dengan kompatibilitas variabel lama `WA_GROUP_BOT_*`. |
| `caption.mjs` | Parser ketat 4 baris `/bayar`, pembersihan spasi, validasi field wajib, dan normalisasi variasi nama perusahaan menjadi `PT BMT`. |
| `payments.mjs` | Filter JID chat pribadi (`@s.whatsapp.net` & `@lid` Baileys v7) vs grup (`@g.us`), antrean persisten tahan restart, deduplikasi pesan, retry otomatis tiap 5 detik saat DB gagal, dan preservasi antrean grup lama. |
| `supabase.mjs` | Klien HTTPS `fetch` ke RPC `record_payment_and_settle_waiting` menggunakan `service_role` key (fail-closed jika bukan kunci server). |
| `auth.mjs`, `phone-pairing.mjs`, `pairing.mjs` | Penyimpanan kredensial & Signal keys Baileys terenkripsi, permintaan kode pairing 8 digit (1 kali per socket), dan halaman QR loopback opsional (`--qr`). |
| `store.mjs` & `process-lock.mjs` | Enkripsi AES-256-GCM atomic write ke `.state/runtime.enc` dan lock file agar hanya 1 instance worker yang mengakses `.state/`. |
| `tests/*.test.mjs` | 22 automated unit & integration tests (private chat, `@lid`, deduplikasi, concurrency, crash recovery, phone pairing, legacy group). |

---

## 3. Prasyarat & Instalasi

- **Node.js 22+** dan npm.
- Nomor WhatsApp tujuan (`+62 851-8170-0991`) yang akan ditautkan sebagai *Perangkat Tertaut*.
- Database Supabase yang sudah menjalankan migrasi SQL `001`–`010` dari `../backend/migrations/` (terutama RPC `record_payment_and_settle_waiting` pada migrasi `010`).

```powershell
cd whatsapp-bot
npm.cmd ci
```

---

## 4. Konfigurasi Environment (`.env`)

Salin `.env.example` menjadi `.env`:

```dotenv
# Kredensial Supabase (fallback otomatis ke ../backend/.env jika dikosongkan)
SUPABASE_URL=https://your-project-ref.supabase.co
SUPABASE_KEY=your_supabase_service_role_key

# Mode Bot WhatsApp Baileys (private = chat pribadi ke +62 851-8170-0991)
WA_BOT_MODE=private
WA_BOT_ENABLED=true
WA_BOT_TARGET_PHONE=6285181700991
WA_BOT_SESSION_KEY=replace_with_64_hex_characters

# Opsional: paksa versi WA Web tertentu jika suatu saat diperlukan (misal 2.3000.1058158725)
# WA_BOT_WA_VERSION=

# Opsional: ubah ke qr jika ingin halaman QR alih-alih kode pairing 8 digit
# WA_BOT_PAIRING_METHOD=code
```

Generate `WA_BOT_SESSION_KEY` (64 karakter hex acak) **satu kali saja** untuk instalasi baru:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> Pertahankan nilai `WA_BOT_SESSION_KEY` yang sama agar file `.state/runtime.enc` tetap dapat didekripsi setelah restart. Jangan pernah membagikan kunci ini atau memasukkannya ke Git.

---

## 5. Perintah Operasional

Jalankan seluruh perintah dari dalam folder `whatsapp-bot/`:

| Perintah | Fungsi |
| --- | --- |
| `npm.cmd run check` | Memeriksa validitas `.env` dan enkripsi tanpa menghubungkan WhatsApp atau menulis ke database. |
| `npm.cmd start` | Menjalankan worker utama. Jika belum tertaut, otomatis menggunakan **Kode Pairing 8 Digit** (tekan `Enter` untuk langsung memakai `WA_BOT_TARGET_PHONE`). |
| `npm.cmd run code` | Eksplisit menjalankan bot dengan metode **Kode Pairing 8 Digit**. |
| `npm.cmd run pair` | Mereset sesi lama secara aman (`--reset-session --confirm-reset`) dan menautkan ulang dengan **Kode Pairing 8 Digit** **tanpa menghapus** antrean pembayaran yang tertunda. |
| `npm.cmd run qr` | Opsi cadangan menautkan menggunakan halaman QR lokal (`127.0.0.1`). |
| `npm.cmd run groups` | Mode lama untuk melihat daftar grup (`@g.us`) apabila ingin memakai `WA_BOT_MODE=group`. |
| `npm.cmd test` | Menjalankan seluruh 22 pengujian otomatis (`tests/*.test.mjs`). |

### Cara Menautkan dengan Kode 8 Digit (Default)
1. Jalankan `npm.cmd start` (atau `npm.cmd run pair` untuk tautan ulang).
2. Saat diminta nomor bot (`[Bot] Nomor WhatsApp bot [Enter untuk 6285181700991]:`), tekan **Enter**.
3. Terminal akan menampilkan kode 8 karakter, misalnya `ABCD-EFGH`.
4. Di HP WhatsApp nomor `+62 851-8170-0991`: buka **Perangkat tertaut → Tautkan perangkat → Tautkan dengan nomor telepon saja**, lalu masukkan kode tersebut.

---

## 6. Format Pesan Pembayaran yang Didukung

Pelanggan melampirkan **foto bukti transfer** ke chat pribadi `+62 851-8170-0991` dengan **caption tepat 4 baris**:

```text
/bayar
Nama Lengkap
PT BMT
Divisi
```

- Tidak membedakan huruf besar/kecil (`Budi Santoso` = `budi santoso`).
- Variasi nama perusahaan lama (misalnya `PT Bright Mobile Telecommunication`, `pt bmt`) otomatis diseragamkan ke `PT BMT`; nama perusahaan lain tetap dipertahankan sesuai pesanan.
- Pesan teks tanpa foto, foto *view-once*, caption kurang/lebih dari 4 baris, pesan grup (pada mode `private`), dan pesan dari nomor bot sendiri (`fromMe`) otomatis diabaikan.

---

## 7. Pengujian & Troubleshooting

Jalankan suite pengujian:

```powershell
npm.cmd test
```

| Gejala | Penyebab & Solusi |
| --- | --- |
| `status 405` berulang saat konek | Versi protokol WA Web lama ditolak server. Versi terbaru `worker.mjs` sudah mengambil versi terbaru otomatis via `fetchLatestWaWebVersion()` dan mereset cache saat `405`. Jika masih terjadi karena sesi lama rusak, jalankan `npm.cmd run pair`. |
| `Bot belum aktif` | Ubah `WA_BOT_ENABLED=true` di `whatsapp-bot/.env`. |
| Pesan pembayaran tidak tercatat | Pastikan pesan berisi **foto + caption 4 baris** dalam 1 pesan, dikirim dari nomor pelanggan (bukan nomor bot sendiri), ke chat pribadi `+62 851-8170-0991`. |
| Pembayaran tercatat sebagai `ambiguous` | Terdapat lebih dari 1 `waiting_payments` aktif untuk identitas yang sama; selesaikan manual di portal admin `/ogi`. |
| Retry database terus-menerus | Pastikan `SUPABASE_URL`, `SUPABASE_KEY` (`service_role`), dan migrasi `010_customer_identity_links.sql` sudah terpasang di Supabase. |
| Hosting produksi | Jalankan sebagai proses persisten (systemd / PM2 di VPS). Jangan dijalankan di platform serverless karena membutuhkan WebSocket & folder `.state/` lokal. |


## Analytics setelah migrasi 013

Terapkan backend/migrations/013_customer_security_and_attribution.sql setelah 012 sebelum menggunakan backend terbaru. Bot tetap memanggil record_payment_and_settle_waiting; trigger orders menangani purchase rekomendasi terverifikasi saat pembayaran selesai. Tidak diperlukan perubahan format /bayar atau nomor tujuan. Foto/caption tetap merupakan laporan, bukan verifikasi mutasi bank.
