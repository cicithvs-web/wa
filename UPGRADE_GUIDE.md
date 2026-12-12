# Upgrade Guide — `cicithvs-web/wa` v5.0.0 (Baileys v7 ESM + Interactive & AI Rich UI)

## Apa yang Berubah?

1. **Upgrade ke Official `@whiskeysockets/baileys` `7.0.0-rc14` + ESM penuh (`"type": "module"`)**
   - Seluruh file (`index.js`, `download-ytdlp.js`, `src/*.js`) sudah dimigrasi dari CommonJS ke ESM.
   - `merged.js` diganti nama menjadi `merged.cjs` (`npm run start:legacy`) agar tetap kompatibel dengan CommonJS.
   - Memperbaiki pembacaan PDF di `src/ai.js` agar kompatibel dengan `pdf-parse` v2 (`PDFParse`).
   - **Login QR & Pairing Code Stabil (`Ubuntu/Chrome`):** Browser default memakai `['Ubuntu', 'Chrome', '22.04']` (opsional `WA_BROWSER=android` via env untuk uji coba).
   - **Restorasi Penuh View Once di Baileys v7 (`CB:message` PDO Resend Hook + PR #2900 Fix):**
     - Di Baileys `7.0.0-rc14`, `messages-recv.js` mengecualikan `view_once_unavailable_fanout` dari `requestPlaceholderResend` (itulah penyebab `.open` jalan di Baileys v6 tetapi gagal di v7).
     - `index.js` kini menangkap `<unavailable type="view_once_unavailable_fanout"/>` dan langsung memanggil `sock.requestPlaceholderResend()` ke HP utama persis seperti Baileys v6, ditambah fallback request on-demand saat `.open`/`.sticker` dipanggil dan fix host `a.whatsapp.net` -> `mmg.whatsapp.net` (PR #2900).
   - **Default Interactive `biz minimal` + Teks Clean Profesional:** Mode default menggunakan node `biz` minimal yang sudah teruji berjalan normal, dengan gaya teks bersih tanpa emoji berlebihan.
   - **Perbaikan Total Bug Balasan Berulang (`.help` / command muncul lagi berjam-jam kemudian):**
     - Memblokir total `type === 'append'` (hanya memproses `type === 'notify'`).
     - Dedup persisten ke disk (`processed_msgs.json`, TTL 7 hari) menggunakan `msg.key.id` saja (kebal duplikat LID vs PN).
     - Menolak pesan tanpa timestamp valid (`0`/`undefined`), pesan > 60 detik, dan pesan sebelum bot boot.
     - `emitOwnEvents: false` + cache pesan terkirim (`wasSentByBot` + `getCachedMessage` untuk `getMessage`).
     - Cleanup socket lama (`removeAllListeners` + tutup WS) & guard timer reconnect di `index.js`.

2. **Modul UI Terpusat (`src/ui.js`) dengan Fallback Otomatis**
   - **Album Message (native v7):** Downloader TikTok slideshow & carousel IG/X/FB (`src/downloader.js`) otomatis mengirim >1 media sebagai 1 kotak Album Grid.
   - **Interactive Dropdown & Toggle Buttons (`nativeFlowMessage`):**
     - `.help` / `.menu` → Dropdown kategori menu + tombol cepat Status Bot.
     - `.ai`, `.dlstatus`, `.welcome`, `.tag`, `.reminder` → Kartu status dengan tombol toggle 1-tap.
     - `.reminders` & `.listauto` → Dropdown pilih item untuk langsung hapus tanpa ketik manual.
     - Deteksi View Once → Tombol 1-tap `🔓 Buka View Once`.
   - **Interactive Button Click Router (`src/handler.js`):** Klik tombol `quick_reply` & `single_select` langsung diteruskan ke `handleCommand()`.
   - **AI Rich Response (`richResponseMessage`):**
     - `.status` tampil sebagai tabel responsif (tidak miring di layar HP).
     - Jawaban AI (`.ask` & auto-reply AI) yang mengandung code block atau tabel Markdown otomatis dikirim sebagai AI Rich Code Block (syntax highlight + tombol copy) dan Tabel responsif.
   - **Welcome Card (`src/welcome.js`):** Kartu sambutan dengan avatar member/grup.
   - **Command Baru Native Baileys v7:**
     - `.toptv` — Ubah video menjadi Video Note bulat (PTV).
     - `.tagall <pesan>` — Mention `@all` native WhatsApp (owner-only).

## Cara Pakai di Server / Lokal

> **Syarat:** Node.js **v20+** (disarankan v22 LTS) & `ffmpeg` terpasang.

```bash
# 1. Ekstrak ZIP (atau timpa file ke folder repo lokal kamu)
# 2. Install dependency (otomatis jalankan download-ytdlp.js)
npm install

# 3. Jalankan bot
npm start
```

> **Catatan Auth:** Jika sebelumnya login dengan Baileys v6 dan mengalami error sesi setelah upgrade ke v7, hapus folder `auth_info/` lalu scan QR ulang di terminal atau `http://localhost:3000/qr`.

## Saklar Cepat Fitur UI (`src/config.js`)

Jika sewaktu-waktu WhatsApp mengubah tampilan salah satu format non-resmi, matikan langsung dari `CONFIG` di `src/config.js` tanpa ubah kode lain:

```js
UI_INTERACTIVE  : true, // dropdown menu & tombol quick_reply
UI_AI_RICH      : true, // AI Rich Response (code block + tabel)
UI_ALBUM        : true, // album grid downloader
UI_WELCOME_CARD : true, // kartu welcome dengan avatar
```
