# MDL Exporter (Userscript)

Userscript gratis & 100% lokal (client-side) untuk mengekspor daftar tontonan MyDramaList ke file `.json` lengkap (cocok untuk **MDLWrap**, backup pribadi, atau analisis sendiri).

- **Tanpa backend / server** — semua proses & cache berjalan di browser user sendiri.
- **Zero privileged grants** (`@grant none`) — aman, transparan, jalan di Chrome, Edge, Brave, Firefox, Safari, & browser HP yang mendukung userscript.
- **Raw URL untuk GreasyFork / Auto-sync:** `https://raw.githubusercontent.com/Kh1zZ/mdl-exporter/main/mdl-exporter.user.js`

## Data yang Diexport

- **Level 1 (Dramalist):** `id`, `slug`, `url`, `title`, `status`, `country`, `year`, `type`, `score` (`0.0` otomatis jadi `null`), `episodes_seen`, `episodes_total`.
- **Level 2 (`watchaction`, khusus akun sendiri):** `date_start`, `date_finish`, `times_rewatched`, plus fallback `updated_at` / `date_added` jika tersedia.
- **Level 3 (Halaman detail & `/cast`, di-cache via IndexedDB):** `duration_min`, `global_score`, `ranked`, `popularity`, `content_rating`, `poster`, `genres`, `tags`, `networks`, `aired_start`, `aired_end`, `directors`, `screenwriters`, `cast` (lengkap dengan `role_group`: `Main Role`, `Support Role`, `Guest Role`, dll.).

Lihat contoh struktur output di [`schema.example.json`](./schema.example.json).

## Cara Install

1. Install extension **Tampermonkey** atau **Violentmonkey** di browser.
   - *Pengguna Chrome 138+ / Edge:* klik kanan ikon Tampermonkey → **Manage Extension** → aktifkan **Allow User Scripts**. *(Chrome versi lama: aktifkan **Developer Mode** di `chrome://extensions`.)*
2. Install dari **GreasyFork** (atau buat script baru di dashboard Tampermonkey/Violentmonkey lalu paste isi [`mdl-exporter.user.js`](./mdl-exporter.user.js)).
3. Buka halaman dramalist kamu: `https://mydramalist.com/dramalist/<username>`.
4. Klik tombol **`MDL Exporter`** di pojok kanan bawah.
5. Pilih opsi yang diinginkan → klik **`Mulai Export JSON`**.
6. File `mdl-export-<username>-<tanggal>.json` akan otomatis terdownload.

## Fitur Keamanan & Kenyamanan

- **Shadow DOM UI:** tampilan modal nggak bentrok dengan CSS bawaan MDL maupun userscript lain (mis. BetterMDL).
- **Paralel + Auto-Throttle (v1.1.0):** pilih kecepatan **Aman (3×)**, **Normal (6×)**, atau **Cepat (10×)** — Level 2 (`watchaction`), detail drama, dan `/cast` diproses paralel dalam satu pool request dengan live ETA & otomatis menurunkan kecepatan sementara jika MDL mengembalikan HTTP `429`/`502`/`503`.
- **IndexedDB Cache (Bulk Preload):** cache dibaca sekali di awal (1 transaksi), drama lama di-cache 30 hari, drama tahun berjalan 3 hari — export ulang jauh lebih cepat.
- **Pause / Resume / Cancel:** aman kalau list kamu ratusan judul.
- **Privacy Guard:** `watchaction` (tanggal pribadi) otomatis **dimatikan** jika kamu sedang membuka dramalist publik milik orang lain.

## Catatan

Jika ada judul yang gagal di-fetch, detailnya otomatis dicatat di field `"errors"` pada file JSON hasil export (tidak menghentikan seluruh proses).

## License

[MIT](./LICENSE)
