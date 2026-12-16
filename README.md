# Marketplace Agent

Server **MCP** yang berjalan di **VPS (Docker)** supaya **chat Claude** menjadi antarmuka utama untuk mengelola toko Shopee
(Delova Wardrobe, Kids, Scarf) lewat Shopee Open Platform API v2: audit SEO, ubah nama & deskripsi produk massal, dan atur flash sale.
Mulai v0.3 juga mendukung **TikTok Shop** (Partner Center API): audit SEO, edit judul/deskripsi lewat antrian yang sama, dan promosi (diskon, harga tetap, flash sale).

```
Claude (chat) ──MCP/HTTPS──▶ VPS (Next.js, /api/mcp) ──▶ Shopee Open Platform API
                                      │
                                      └── Upstash Redis (token toko + backup)
```

Pembagian peran: **Claude yang menulis ulang judul/deskripsi** (keyword, gaya brand). Aplikasi ini memvalidasi aturan Shopee,
membuat backup, dan mengirimkannya dengan aman.

## Tool yang tersedia di Claude

| Area | Tool | Keterangan |
|---|---|---|
| Toko | `list_shops`, `shop_info` | Multi-toko; sebut `shop_id` bila lebih dari satu |
| Produk | `list_products`, `get_products` | Paginasi `offset`; deskripsi dipotong di list |
| SEO | `seo_audit` | Judul 20-120 karakter, kapital, emoji, spam, kata berulang, deskripsi ≤3000 |
| Edit kecil (langsung) | `preview_product_changes`, `apply_product_changes`, `list_backups`, `rollback_changes` | Dry-run default, backup otomatis, maks 40 produk/panggilan |
| **Edit massal (antrian)** | `queue_enqueue`, `queue_control`, `queue_status`, `queue_list`, `queue_run` | Hingga 2000 produk/job, diproses otomatis di latar belakang |
| Flash sale | `flash_sale_time_slots`, `_list`, `_detail`, `_create`, `_set_status`, `_delete` | Dry-run default; hapus butuh `confirm` |

## Tool TikTok Shop

Aktif bila `TIKTOK_APP_KEY`, `TIKTOK_APP_SECRET`, `TIKTOK_SERVICE_ID` diisi (lihat DEPLOY-VPS.md, bagian TikTok Shop). ID produk TikTok selalu **string** (melebihi batas angka JavaScript).

| Area | Tool | Keterangan |
|---|---|---|
| Toko | `tiktok_list_shops` | Satu otorisasi seller bisa membawa beberapa toko |
| Produk | `tiktok_list_products`, `tiktok_get_products` | Paginasi `page_token`; deskripsi berupa HTML |
| SEO | `tiktok_seo_audit`, `tiktok_preview_changes` | Batas judul 25-255, deskripsi maks 10000; preview membandingkan dengan isi toko |
| Edit massal | `queue_enqueue` dengan `platform: "tiktok"` | Antrian, rollback, retry, dashboard sama dengan Shopee (~35 produk/menit) |
| Promosi | `tiktok_promotion_list`, `_detail`, `_create`, `_add_products`, `_remove_products`, `_deactivate` | `DIRECT_DISCOUNT`, `FIXED_PRICE`, `FLASH_SALE`; dry-run default; hapus/nonaktif butuh `confirm` |

> TikTok memeriksa ulang (audit) produk yang judul/deskripsinya diubah, sehingga produk bisa sempat berstatus "Pending" sebelum kembali aktif.
> Path endpoint 202309 untuk produk & promosi ditulis dari dokumentasi Partner Center namun **belum diuji ke toko nyata**; uji dengan 1-2 produk dan `dry_run` dulu.

## Deploy di VPS (Docker)

Untuk VPS yang sudah menjalankan aplikasi lain: lihat **[DEPLOY-VPS.md](DEPLOY-VPS.md)** (compose terisolasi, Redis internal, `deploy/preflight.sh` untuk cek bentrok, snippet Caddy).

## Antrian edit massal

Untuk ratusan produk, Claude memasukkan perubahan ke **antrian** (disimpan di Redis) lalu worker di server memprosesnya
sedikit demi sedikit. Anda tidak perlu menunggu di chat.

```
Claude ──queue_enqueue (≤100/panggilan, berulang)──▶ job DRAFT
Claude ──queue_control start (setelah Anda setuju)──▶ job QUEUED
Worker /api/worker/run: proses ~38 dtk (~75-90 produk) ─▶ memicu dirinya sendiri ─▶ ... ─▶ COMPLETED
Claude ──queue_status──▶ "380/500 selesai, 2 gagal, ±2 menit lagi"
```

**Contoh:** "Tulis ulang judul semua 500 produk kebaya, antrekan, jangan jalan dulu." → Anda cek sampel → "Oke, jalankan." →
"Bagaimana progresnya?" → "Ada yang gagal? Coba ulang." → "Kembalikan semuanya" (rollback).

| Aksi `queue_control` | Fungsi |
|---|---|
| `start` / `resume` | Mulai job draft / lanjutkan job yang dijeda |
| `pause` / `cancel` | Jeda / batalkan sisa (yang sudah terubah tetap) |
| `retry_failed` | Antrekan ulang produk yang gagal |
| `rollback` | Buat job baru yang memulihkan nama/deskripsi asli semua produk yang sudah berubah |

**Perilaku yang sudah dijaga:**
- **Berurutan & aman bersamaan:** satu worker per job (lock), job diproses sesuai urutan dibuat, rate limit dihormati.
- **Nilai asli disimpan sebelum menulis**, sehingga rollback tetap benar walau worker mati di tengah jalan (sudah dites).
- **Error sementara** (server sibuk, timeout, rate limit) dicoba ulang sampai 3 kali; **error permanen** (mis. data ditolak) langsung ditandai gagal dengan alasan, dan produk lain tetap lanjut.
- **Circuit breaker:** 5 gagal berturut-turut atau masalah otorisasi/izin → job **dijeda otomatis** dengan alasan, bukan menghajar API terus. Perbaiki masalahnya, lalu `resume`.
- Produk yang isinya sudah sama dilewati tanpa panggilan API. Produk yang sama dimasukkan dua kali → versi terakhir yang dipakai.
- Pause/cancel dari Claude langsung dihormati worker.

**Penggerak worker (tiga lapis):**
1. **Berantai otomatis** — setiap `start`/`resume` memicu worker; worker memicu dirinya lagi sampai antrian habis.
2. **Penjadwal internal** — tiap 60 detik (`WORKER_INTERVAL_SECONDS`) aplikasi memanggil worker-nya sendiri sebagai jaring pengaman, melanjutkan antrian yang macet.
3. **`queue_run`** — Claude menjalankan worker manual ~30 dtk dari chat bila (1) dan (2) tidak berjalan.

## Dashboard

Halaman `/dashboard/kalender` menampilkan kalender bulanan per akun toko (Shopee dan TikTok dipisah): hari yang sudah punya flash sale terjadwal vs yang belum, zona WIB. Dashboard memakai Tailwind CSS (tata letak admin: sidebar, kartu ringkasan, mode terang/gelap, responsif). Buka `https://<domain>` (otomatis ke `/login` bila belum masuk, ke `/dashboard` bila sudah) dan masuk dengan password dari `DASHBOARD_PASSWORD` (bila kosong: `MCP_SECRET`). Isinya: daftar toko terhubung + perkiraan tanggal berakhir izin akses
(30 hari sejak token diperbarui, diperpanjang otomatis saat toko dipakai), tombol hubungkan/hubungkan ulang toko, serta progres job antrian
secara langsung (berhasil/gagal/menunggu, ETA, alasan jeda, daftar gagal) dengan kontrol mulai, jeda, lanjutkan, batalkan, coba ulang, rollback, dan jalankan worker.
Ringkasan menampilkan jumlah flash sale (akan datang / berlangsung) dan voucher aktif per toko, dihitung terpisah per toko; rincian berbentuk tabel ada di halaman `/dashboard/flash-sale` dan `/dashboard/voucher` (jadwal flash sale Shopee dan TikTok); membuat/mengubah flash sale tetap lewat chat Claude. Tabel voucher memuat kode, diskon, min. belanja, pemakaian, dan tanggal berakhir; voucher TikTok Shop belum didukung.

## Contoh percakapan

- "Daftar toko Shopee yang terhubung."
- "Audit SEO halaman pertama produk Delova Wardrobe, tampilkan yang bermasalah."
- "Tulis ulang judul 20 produk kebaya itu dengan keyword *kebaya modern wanita*, 90-120 karakter. Preview dulu."
- "Oke, terapkan." → Claude memanggil `apply_product_changes(dry_run=false)`.
- "Kembalikan perubahan tadi." → `rollback_changes`.
- "Buat flash sale slot besok jam 12:00 untuk produk X harga 79rb, limit 2 per pembeli."

Untuk lebih dari beberapa puluh produk Claude memakai antrian (lihat di atas).

## Keamanan

- **`MCP_SECRET` = akses penuh ke toko.** Simpan seperti password. Tanpa `MCP_SECRET` (atau kurang dari 16 karakter) semua endpoint menolak request.
- Connector Claude.ai tidak bisa mengirim header kustom, sehingga kunci ada di URL (`?key=`) dan bisa muncul di log. Ganti `MCP_SECRET` bila bocor (lalu perbarui URL connector).
  Untuk keamanan lebih tinggi, tambahkan OAuth penuh (pengembangan lanjutan).
- Semua operasi tulis default **dry-run**; perubahan yang melanggar batas Shopee dilewati; backup otomatis sebelum menimpa; `SHOPEE_READ_ONLY=true` memblokir semua penulisan.
- Token Shopee disimpan di Redis, bukan di repo. Jangan commit `.env`.

## Catatan penting

- Endpoint & nama field ditulis dari dokumentasi Shopee Open Platform v2 tetapi **belum diuji ke toko nyata**
  (butuh kredensial). Uji dulu dengan `SHOPEE_ENV=sandbox` atau 1-2 produk. Modul flash sale paling perlu diverifikasi.
- Akses API produk/flash sale tergantung izin (permission) app Anda di Shopee Open Platform.
- Kecepatan antrian ±75-90 produk/menit (batas rate limit Shopee); 500 produk ≈ 6 menit.
- Akun utama (*main account*) Shopee belum didukung; otorisasi dilakukan per toko.

## Pengembangan lokal

```bash
npm install
cp .env.example .env.local      # isi; tanpa Redis, data disimpan di .data/ (di-gitignore)
npm run dev                     # http://localhost:3000/api/mcp?key=...
npm test                        # 76 tes: signing (Shopee & TikTok), SEO, auth, bulk, antrian, dashboard, promosi, Redis nyata
npm run typecheck
```

Uji tanpa Claude (MCP Inspector): `npx @modelcontextprotocol/inspector` → Streamable HTTP → URL di atas.

## Struktur

```
src/app/api/[transport]/route.ts   endpoint MCP (/api/mcp), auth rahasia
src/app/dashboard + api/dashboard/*   dashboard (login cookie, data, aksi)
src/lib/dashboard.ts               ringkasan toko/job, status kedaluwarsa
src/app/api/shopee/connect         mulai otorisasi toko
src/app/api/shopee/callback        Redirect URL Shopee, simpan token
src/lib/shopee.ts                  signing HMAC, OAuth, auto-refresh token
src/app/api/worker/run             worker antrian (self-chaining + cron)
src/lib/queue.ts                   antrian: enqueue, kontrol, worker, rollback
src/lib/tools.ts                   definisi tool untuk Claude
src/lib/{products,bulk,seo,flashSale}.ts
src/lib/tiktok*.ts                 klien TikTok Shop, produk, promosi
src/app/api/tiktok/{connect,callback}  otorisasi toko TikTok
src/lib/store.ts                   Upstash Redis (prod) / file (lokal)
tests/
```

Versi Python/CLI sebelumnya (v0.1) masih ada di riwayat git.


## Dashboard: lihat dan setujui (tanpa edit langsung)

Dashboard hanya untuk **melihat dan menyetujui**. Alurnya:
1. Minta Claude di chat: "usulkan perbaikan judul untuk produk Kids yang skornya di bawah 70". Claude memakai tool `propose_changes` (tidak menulis ke marketplace) dan `score_text` untuk mencoba kandidat judul.
2. Buka menu **Persetujuan**: usulan dikelompokkan per brand (Wardrobe, Kids, Scarf, Daily) dengan skor judul/deskripsi sebelum → sesudah. Centang per produk atau per brand, lalu **Setujui** / **Tolak** massal.
3. Saat disetujui, nilai lama dicadangkan lalu perubahan ditulis ke Shopee/TikTok. Bila produk berubah sejak usulan dibuat, usulan ditandai *Kedaluwarsa* dan tidak ditulis. Usulan yang sudah diterapkan bisa **dibatalkan** dari tab Diterapkan.

Menu **Produk Shopee** dan **Produk TikTok Shop** (terpisah) hanya menampilkan daftar produk + skor, tanpa tombol ubah/hapus. Semua penulisan mengikuti `SHOPEE_READ_ONLY`.

**Skor SEO (0-100, grade A ≥90, B ≥75, C ≥60, D)** memakai aturan baku di `seo.ts`: judul (panjang min/maks per marketplace, < 70 karakter masih bisa dimaksimalkan, huruf kapital berlebihan, emoji, kata spam, kata diulang) dan deskripsi (panjang min/maks; < 300 karakter -15 sebagai saran). Skor gabungan = 60% judul + 40% deskripsi.

## Penjualan, traffic, retur, iklan + Insight AI

Menu **Penjualan & traffic** (Shopee, per toko, 7/14/30 hari): omzet, pesanan, nilai rata-rata pesanan, retur, biaya iklan, ROAS/ACOS/TACOS, grafik harian, **produk traffic bagus tapi konversi jelek**, **retur tertinggi** (dengan alasan utama), dan produk terlaris. Claude juga bisa memintanya lewat tool `sales_traffic_report` (opsi `with_ai`).

- Sumber: order (`get_order_list`/`get_order_detail`), retur (`returns/get_return_list`), traffic produk (`get_item_extra_info`: views, sale), iklan (`ads/get_all_cpc_ads_daily_performance`). Tiap bagian gagal sendiri-sendiri dan tampil sebagai peringatan (mis. izin Retur/Iklan belum aktif di app Shopee).
- **Konversi** = terjual ÷ dilihat seumur produk (Shopee tidak memberi funnel per periode). Produk dianggap "traffic bagus, konversi jelek" bila tayangannya di kelompok atas (≥100) dan konversinya di bawah median toko.
- Iklan: hanya iklan CPC toko; GMV Max terpisah dan belum dihitung. TikTok Shop belum didukung.
- Laporan di-cache 30 menit (tombol Muat ulang untuk paksa).

**Insight AI** memakai API kompatibel OpenAI (default Kenari). Atur dari dashboard: menu **Pengaturan AI** — alamat API (ada preset Kenari/OpenRouter/Groq/Gemini), kunci API, tombol **Muat daftar model** (dropdown model yang tersedia), dan **Tes koneksi** (memakai isi formulir walau belum disimpan). Kunci disimpan terenkripsi (AES-256-GCM, diturunkan dari `MCP_SECRET`) dan tidak pernah dikirim balik ke browser; bila `MCP_SECRET` diganti, kunci harus diisi ulang. Pengaturan di dashboard menimpa `.env`; isian `.env` (`LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL`) hanya cadangan.

Yang dikirim ke penyedia hanya angka agregat dan nama produk, tanpa data pembeli. Hasil di-cache 6 jam.

## Skor AI & sinkronisasi aturan baku

Skor listing AI (`ai_score_listing`, tombol "Nilai dengan AI" di detail produk) memakai rubrik di `src/lib/rubric.ts`, yang disalin dari dokumen **"Aturan Kerja Tim AI Delova (Baku)"**. Parameter yang diperiksa kode (format judul baku, panjang, klaim terlarang, scarf ≠ batik, aturan Kids) dan yang dinilai AI (kata kunci natural, karakter brand, kelengkapan, tanpa data karangan) ditandai di `PARAMS`; parameter di luar dokumen baku ditandai `source: "tambahan"`.

**Bila aturan baku berubah** (alur yang ditetapkan Aditya):
1. Caca mendelegasikan satu karyawan (pengelola sistem agent marketplace) untuk menyelaraskan sistem ini.
2. Karyawan memperbarui `PARAMS`, `WEIGHT`, dan pola `BANNED`/`KIDS_*` di `src/lib/rubric.ts`, serta `RUBRIC_DATE` ke tanggal revisi dokumen. `rubricVersion()` ikut berubah sehingga semua cache skor lama otomatis tidak dipakai.
3. Jalankan `npm test`, deploy, lalu cek dengan tool MCP `rubrik_skor` (versi, tanggal acuan, parameter).
4. Laporkan ke Aditya: aturan apa yang berubah dan bagian sistem mana yang disesuaikan.
Cek kesesuaian kapan saja: bandingkan `acuan_dokumen` pada `rubrik_skor` dengan tanggal revisi terakhir dokumen baku.

## Panduan Shopee Mall (diterapkan 16 Des 2026)

Dokumen **"Panduan Toko dan Produk Shopee Mall"** (rev. 26/1) diterapkan di dua tempat:
- **Rubrik skor** (`src/lib/rubric.ts`, parameter `source: "mall"`): `mall_judul` (nama 4-10 kata, Title Case, tanpa full kapital kecuali brand, tanpa spam: Terkini, Stylish, Terbaru, Premium, Murah, Bukan, COD), `mall_makna` (dinilai AI: tanpa makna berulang, mis. Daster = Gamis), `mall_deskripsi` (min 15 kata, tanpa website/sosmed/telepon/e-commerce lain, ada size chart). Bobot parameter lain disesuaikan agar total tetap 100. `MALL_GUIDE_DATE` ikut sidik jari `rubricVersion()`, jadi skor lama otomatis dihitung ulang.
- **Audit kesiapan Mall** (`src/lib/mall.ts`): tool MCP `mall_audit` memeriksa nama toko ("... Official Store"), username, deskripsi halaman toko (maks 500 karakter, "akun resmi", jam operasional), jumlah SKU (min 10, rekomendasi 25), lalu per produk: judul, deskripsi, minimal 3 foto, dan duplikasi nama. `mall_panduan` menampilkan 12 aturan beserta mana yang otomatis dan mana yang harus dicek manual (ukuran sampul/profil/banner, spesifikasi BPOM, pengiriman Instant, GOX).
- **Foto**: batas minimal sisi gambar yang diunggah (`propose_cover`, `propose_images`, `shopee_upload_image`) dinaikkan dari 330 ke 500 px (resolusi di atas 500x500).

Catatan: nama field `get_profile` (username, description) belum diverifikasi di sandbox; bila kosong, `mall_audit` memberi peringatan dan meminta cek manual. Bila panduan Mall berubah, ikuti alur yang sama dengan aturan baku di bawah (perbarui `MALL_RULES`, fungsi cek, dan `MALL_GUIDE_DATE`).

## Cover & deskripsi massal (Shopee)

- `propose_images`: foto produk Shopee massal, 4 mode: `cover` (ganti gambar pertama), `append` (tambah di akhir), `insert` (sisipkan di posisi), `replace_all` (ganti seluruh galeri). `propose_cover` = singkatan mode cover. Input URL HTTPS publik (mis. Delova Studio); tiap gambar JPG/PNG, 1:1, min 330 px, maks 10 MB; maks 9 gambar per produk. Saat disetujui di **Persetujuan**: gambar diunggah (`media_space/upload_image`) lalu `update_item` memperbarui daftar gambar; daftar lama disimpan untuk **Batalkan**. Dashboard menampilkan galeri lama vs gambar baru.
- `shopee_upload_image`: unggah gambar ke media space dan ambil `image_id` untuk visual lain (foto variasi, gambar deskripsi, logo/banner toko) lewat `shopee_api_call`. Video belum didukung (unggah multipart bertahap).
- `propose_description_bulk`: satu operasi (append/prepend/replace) untuk banyak produk; deskripsi berbeda per produk tetap lewat `propose_changes`.
- Belum diuji ke Shopee sungguhan: nama field respons `upload_image` dan batas gambar. Coba dulu pada satu produk.

## Semua fitur dashboard lewat MCP (Claude)

| Dashboard | Tool MCP |
|---|---|
| Ringkasan toko & izin | `dashboard_overview` |
| Flash sale / Kalender / Voucher | `flash_sale_*`, `upcoming_promos`, `list_vouchers` |
| Produk Shopee & TikTok (harga, skor) | `catalog_products`, `product_detail` |
| Persetujuan (usulan, setuju, tolak, batal) | `propose_changes`, `propose_cover`, `propose_description_bulk`, `list_proposals`, `decide_proposals` |
| Penjualan & traffic + insight AI | `sales_traffic_report` |
| Skor AI & rubrik | `ai_score_listing`, `rubrik_skor`, `score_text` |
| Kesiapan Shopee Mall | `mall_audit`, `mall_panduan` |
| Pengaturan AI | `ai_settings` (lihat, ganti model) |

`decide_proposals` dengan approve/revert wajib `user_confirmed=true` dan ID eksplisit (maks 40); Claude hanya boleh memakainya setelah Aditya menyetujui di chat. Kunci API (Kenari) sengaja hanya bisa diisi di dashboard, tidak lewat chat. Hubungkan toko (OAuth Shopee/TikTok) tetap lewat browser.

## Akses penuh API Shopee lewat MCP

- `shopee_api_catalog`: cari endpoint umum per modul (product, order, logistics, returns, payment, discount, voucher, flash sale, bundle/add-on deal, ads, sellerchat, account_health, dst). Katalog dari dokumentasi v2, tidak lengkap.
- `shopee_api_call`: panggil endpoint apa pun (`/api/v2/<modul>/<aksi>`) untuk toko terhubung. GET langsung jalan. POST wajib `user_confirmed=true` (persetujuan pengguna di chat); aksi tak bisa dibatalkan (delete/cancel/ship/end/dst) wajib juga `irreversible_ok=true`. Endpoint `auth/` dan `public/` diblokir, upload file tetap lewat `propose_cover`, token tidak pernah ditampilkan, respons >60 KB dipotong.
- `shopee_api_log`: audit semua panggilan tulis. `SHOPEE_READ_ONLY=true` tetap memblokir semua tulis.
- Izin sebenarnya ditentukan oleh app Shopee Anda (scope di Open Platform); endpoint di luar izin akan ditolak Shopee.

## Token Shopee tidak lapse (keep-alive)

Izin aplikasi di Seller Center Shopee (Aplikasi Terhubung, berlaku sampai 2027) berbeda dari **refresh token** yang hanya hidup 30 hari. Toko yang tidak dipakai >30 hari menampilkan `refresh_token_expired` dan harus dihubungkan ulang. Sekarang worker menjalankan `keepAlive()` maksimal sekali per 6 jam: toko dengan sisa refresh token <20 hari diperpanjang otomatis. Toko yang sudah terlanjur kedaluwarsa tidak bisa diperbaiki otomatis; klik **Hubungkan ulang** di dashboard.

## Database penjualan & traffic (cepat)

Laporan **Penjualan & traffic** (dashboard dan tool `sales_traffic_report`) dibaca dari database Redis, bukan langsung dari Shopee (`src/lib/salesDb.ts`).

- **Sinkron pertama**: 30 hari pesanan, retur, iklan, plus snapshot traffic produk.
- **Sinkron berikutnya** hanya yang berubah: pesanan lewat `update_time` (pembatalan/penyelesaian pesanan lama ikut diperbarui, upsert per `order_sn`), retur 7 hari terakhir, iklan 3 hari terakhir, traffic tiap 6 jam.
- **Otomatis**: penjadwal worker menyinkron semua toko tiap ±30 menit; saat laporan dibuka dan data >30 menit, sinkron ringan berjalan dulu. Tombol **Sinkron dari Shopee** memaksa pembaruan.
- **Traffic per periode**: satu snapshot views/terjual per hari disimpan; setelah snapshot awal periode tersedia untuk ≥80% produk, konversi dihitung dari selisih (per periode), bukan seumur produk. Sebelum itu dipakai pendekatan seumur produk dan ditandai di halaman.
- Bagian yang gagal (mis. izin retur) tidak memajukan kursornya dan muncul sebagai peringatan; data lama dibersihkan setelah 95 hari.
