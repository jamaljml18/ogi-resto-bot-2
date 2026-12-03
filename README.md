# Ogi Resto WhatsApp Group Bot

Worker independen berbasis **Node.js 22+ & Baileys** yang berdiri di folder terpisah (`whatsapp-bot/`, sejajar dengan `backend/` dan `frontend/`). Bot ini memantau foto bukti transfer dengan caption `/bayar` pada grup WhatsApp yang diizinkan, lalu mencatatnya langsung ke **Supabase PostgreSQL** melalui RPC `record_payment_and_settle_waiting`.

> Bot menggunakan fitur **Perangkat Tertaut** WhatsApp (*linked device*), bukan API resmi Meta Cloud API. Untuk gambaran integrasi menyeluruh dengan Frontend dan Backend Rust, lihat **[../backend/docs/ARCHITECTURE.md](../backend/docs/ARCHITECTURE.md)**.

## Alur Kerja

```text
Grup WhatsApp (foto + caption /bayar)
  -> caption.mjs (validasi 4 baris & normalisasi PT BMT)
  -> store.mjs (antrean lokal terenkripsi AES-256-GCM di .state/)
  -> supabase.mjs (POST /rest/v1/rpc/record_payment_and_settle_waiting)
  -> PostgreSQL: insert history_payments + pindahkan waiting_payments cocok ke orders
```

- **Mandiri dari Backend Rust**: Bot tidak memanggil HTTP API backend maupun URL frontend/tunnel; cukup membutuhkan akses HTTPS keluar ke Supabase.
- **Foto tidak diunduh**: Aplikasi hanya membaca metadata pesan & teks caption; bukti gambar tetap berada di grup WhatsApp.
- **Bukan validasi mutasi bank**: Tetap cocokkan transfer dengan mutasi rekening BCA. Pelunasan **Kasbon Bulanan** tetap dikonfirmasi manual oleh admin di portal web.

## Struktur Modul

| File | Peran |
| --- | --- |
| `worker.mjs` | Entry point worker, lifecycle koneksi Baileys, mode CLI (`--check`, `--list-groups`, `--pairing-code`, `--reset-session`). |
| `config.mjs` | Memuat konfigurasi dari `.env` lokal (dengan fallback otomatis ke `../backend/.env` untuk kredensial Supabase). |
| `caption.mjs` | Parser caption `/bayar` 4 baris, validasi identitas, dan normalisasi perusahaan `PT BMT`. |
| `payments.mjs` | Antrean pemrosesan pembayaran, deduplikasi ID pesan, dan retry otomatis setiap 5 detik jika database sementara tidak terjangkau. |
| `supabase.mjs` | Klien HTTPS native (`fetch`) menuju RPC Supabase `record_payment_and_settle_waiting` (fail-closed, wajib `service_role` key). |
| `auth.mjs`, `pairing.mjs`, `phone-pairing.mjs` | Manajemen sesi autentikasi Baileys terenkripsi, halaman pairing QR lokal (loopback), dan pairing kode telepon. |
| `store.mjs` & `process-lock.mjs` | Penyimpanan state/antrean terenkripsi di `.state/` dan kunci proses agar hanya 1 worker yang berjalan. |

## Persiapan & Instalasi

Prasyarat:
- **Node.js 22+** dan npm.
- Nomor WhatsApp khusus yang sudah tergabung di grup tujuan.
- Database Supabase yang sudah menjalankan `schema.sql` atau migrasi `001`–`008` dari `../backend/migrations/`.

Jalankan seluruh perintah langsung dari dalam folder `whatsapp-bot/`:

```powershell
cd whatsapp-bot
npm.cmd ci
```

## Konfigurasi Environment

Salin `.env.example` menjadi `.env`, lalu isi konfigurasi berikut:

```dotenv
SUPABASE_URL=https://PROJECT_REF.supabase.co
SUPABASE_KEY=ISI_SERVICE_ROLE_KEY_SUPABASE

WA_GROUP_BOT_ENABLED=true
WA_GROUP_BOT_ALLOWED_GROUPS=120363428750745836@g.us
WA_GROUP_BOT_SESSION_KEY=ISI_KUNCI_HEX_64_KARAKTER_ANDA
```

- Jika `SUPABASE_URL` / `SUPABASE_KEY` dikosongkan di `whatsapp-bot/.env`, worker otomatis membaca fallback dari `../backend/.env`.
- Buat `WA_GROUP_BOT_SESSION_KEY` sekali untuk instalasi baru:
  ```powershell
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```
- Pertahankan kunci yang sama agar `.state/` (sesi & antrean) tetap bisa didekripsi setelah restart. Jangan membagikan kunci, QR, atau kode pairing.

## Perintah Operasional (Skrip npm)

Jalankan dari dalam folder `whatsapp-bot/`:

| Perintah | Kegunaan |
| --- | --- |
| `npm.cmd run check` | Validasi konfigurasi `.env` tanpa menghubungkan WhatsApp atau menulis ke database. |
| `npm.cmd run code` | Menautkan nomor bot menggunakan **kode 8 karakter** (HP: *Perangkat tertaut → Tautkan dengan nomor telepon saja*), lalu menampilkan daftar ID grup. |
| `npm.cmd run groups` | Menautkan via **halaman QR lokal (loopback)** dan menampilkan daftar nama & ID grup (`@g.us`) tanpa mencatat pembayaran. |
| `npm.cmd run start` | Menjalankan worker bot utama secara berkelanjutan untuk memantau grup di `WA_GROUP_BOT_ALLOWED_GROUPS`. |
| `npm.cmd run pair` | Mereset sesi autentikasi lokal untuk penautan ulang **tanpa menghapus** antrean pembayaran yang tertunda. |
| `npm.cmd test` | Menjalankan seluruh unit & integration test bot (`tests/*.test.mjs`). |

> Hanya jalankan **satu proses worker** untuk satu folder `.state/`. Hentikan proses sebelumnya (`Ctrl+C`) sebelum menjalankan mode lain.

## Format Laporan di Grup WhatsApp

Dari akun anggota lain (bukan nomor bot sendiri), kirim **1 foto** dengan caption tepat **4 baris**:

```text
/bayar
Budi Santoso
PT BMT
Produksi
```

- Pencocokan nama, perusahaan, dan divisi **tidak membedakan huruf besar/kecil**; variasi `PT Bright Mobile Telecommunication(s)` / `pt bmt` otomatis diseragamkan menjadi **`PT BMT`**.
- Pesan dari nomor bot sendiri, chat pribadi, teks terpisah tanpa foto, foto *view-once*, grup lain, atau riwayat lama yang tersinkronkan otomatis diabaikan. Bot tidak membalas chat.

## Keamanan, Konsistensi, & Hosting

- **Antrean tahan gangguan**: Pesan ditulis dulu ke `.state/` terenkripsi sebelum dikirim ke Supabase. Bila koneksi gagal, worker mencoba ulang tiap 5 detik.
- **Transaksi atomik & anti-duplikasi**: Pencatatan ke `history_payments` dan pemindahan `waiting_payments → orders` berjalan dalam 1 transaksi database. Hanya pesanan yang dibuat **sebelum** waktu penerimaan laporan yang diselesaikan.
- **Deployment produksi**: Karena worker membutuhkan koneksi WebSocket persisten dan folder `.state/` lokal, jalankan bot di VPS / server host yang menyala terus-menerus—**jangan** dijalankan di serverless function (seperti Vercel Functions). Jika bot sementara mati, website dan konfirmasi manual admin tetap berfungsi normal.

## Troubleshooting Singkat

| Gejala | Tindakan |
| --- | --- |
| Laporan tidak masuk | Pastikan `npm.cmd run start` aktif (bukan mode `groups`), pengirim bukan nomor bot sendiri, grup terdaftar di `WA_GROUP_BOT_ALLOWED_GROUPS`, dan foto + 4 baris caption dikirim dalam 1 pesan. |
| Tidak ada balasan di grup | Normal — bot memang dirancang senyap tanpa membalas pesan. |
| QR gagal dipindai | Gunakan `npm.cmd run code` untuk menautkan via nomor telepon. |
| Retry database terus-menerus | Jalankan `npm.cmd run check`, pastikan `SUPABASE_URL`, `service_role` key, dan migrasi SQL `001`–`008` sudah diterapkan. |
| Sesi logout / *bad session* | Jalankan `npm.cmd run pair` lalu tautkan ulang perangkat. |

## Komponen Terkait

- **Backend API (Rust)**: [../backend/README.md](../backend/README.md)
- **Arsitektur & Struktur Data Lengkap**: [../backend/docs/ARCHITECTURE.md](../backend/docs/ARCHITECTURE.md)
- **Frontend (Next.js)**: [../frontend/README.md](../frontend/README.md)
