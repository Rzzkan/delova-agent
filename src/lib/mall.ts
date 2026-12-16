/**
 * Panduan Toko dan Produk Shopee Mall (rev. 26/1, diterapkan 16 Des 2026).
 * Aturan tingkat toko + foto yang tidak ada di rubrik skor judul/deskripsi (rubric.ts). Pemeriksaan murni, mudah diuji.
 * Bila panduan Mall berubah: perbarui MALL_RULES dan fungsi cek di sini, MALL_GUIDE_DATE di rubric.ts, lalu `npm test`.
 */
import type { Brand } from "./scoring";
import { BRAND_NAME, mallDescriptionIssues, mallTitleIssues } from "./rubric";

export interface MallRule { no: number; topik: string; ketentuan: string; otomatis: boolean }

/** Ringkasan panduan (untuk tool `mall_panduan`); `otomatis` = bisa diperiksa sistem lewat data Shopee. */
export const MALL_RULES: MallRule[] = [
  { no: 1, topik: "Foto profil & sampul toko", ketentuan: "Sampul 320x179, profil 320x320, maks 2 MB; tanpa unsur Shopee; tanpa nama/logo/link e-commerce lain.", otomatis: false },
  { no: 2, topik: "Nama toko", ketentuan: 'Merek HAKI + "Official Store" (wajib), mis. "Delova Wardrobe Official Store". Bukan "Official Shop"/"Official"/"Store" saja.', otomatis: true },
  { no: 3, topik: "Username", ketentuan: "Mengandung nama merek; tanpa angka/nama pemilik.", otomatis: true },
  { no: 4, topik: "Banner halaman toko", ketentuan: "Min 1 gambar dan/atau 1 video, maks 3 video; 640x320 sampai 1200x600, maks 2 MB; tanpa website, sosmed, telepon, e-commerce lain.", otomatis: false },
  { no: 5, topik: "Deskripsi halaman toko", ketentuan: 'Maks 500 karakter, teks (bukan gambar). Wajib: "[Merek] Official Store adalah akun resmi dari [Merek] di platform Shopee" dan jam/hari operasional. Dilarang website, sosmed, telepon, e-commerce lain.', otomatis: true },
  { no: 6, topik: "Jumlah SKU", ketentuan: "Minimal 10 SKU (wajib ≥25 paralel setelah naik Mall; rekomendasi ≥25). Dilarang duplikasi produk sama (kecuali bundling maks 5 SKU).", otomatis: true },
  { no: 7, topik: "Foto produk", ketentuan: "Minimal 3 foto/SKU; tajam, warna asli, resolusi di atas 500x500; sampul latar solid (disarankan putih), produk utuh tidak terpotong; model boleh untuk Fashion; tanpa bingkai milik toko lain.", otomatis: true },
  { no: 8, topik: "Nama produk", ketentuan: "Merek + Nama Produk + spesifikasi ringkas; Title Case; 4-10 kata (11+ dianggap spam); tanpa full kapital kecuali brand; tanpa spam (Terkini, Stylish, Terbaru, Premium, Murah, Bukan, COD); tanpa makna berulang.", otomatis: true },
  { no: 9, topik: "Spesifikasi produk", ketentuan: "Isi Merek; BPOM/P-IRT untuk makanan/obat/parfum; panduan ukuran untuk pakaian; tidak boleh barang bekas.", otomatis: false },
  { no: 10, topik: "Deskripsi produk", ketentuan: "Minimal 15 kata; size chart untuk fashion; dilarang website, sosmed, telepon, atau info toko e-commerce lain.", otomatis: true },
  { no: 11, topik: "Pengiriman", ketentuan: "Aktifkan Instant di Pengaturan Pengiriman > Jasa Kirim dan di tiap produk (min 1 SKU); kirim screenshot bukti.", otomatis: false },
  { no: 12, topik: "Gratis Ongkir Xtra (opsional)", ketentuan: 'Status GOX "Kamu telah mendaftar program ini".', otomatis: false },
];

export const MALL_MIN_SKU = 10;
export const MALL_REC_SKU = 25;
export const MALL_MIN_PHOTOS = 3;
export const MALL_SHOP_DESC_MAX = 500;

export interface Finding { rule: number; ok: boolean; note: string }
const f = (rule: number, ok: boolean, note: string): Finding => ({ rule, ok, note });

export function checkShopName(name: string, brand: Brand): Finding {
  const want = `${BRAND_NAME[brand]} Official Store`;
  const ok = name.trim().toLowerCase() === want.toLowerCase();
  return f(2, ok, ok ? `Nama toko "${name}" sesuai.` : `Nama toko "${name}" belum sesuai; Mall mewajibkan "${want}".`);
}

export function checkUsername(username: string, brand: Brand): Finding {
  const key = BRAND_NAME[brand].toLowerCase().replace(/\s+/g, "");
  const flat = username.toLowerCase().replace(/[._-]/g, "");
  const hasBrand = flat.includes(key) || flat.includes("delova");
  const hasDigit = /\d/.test(username);
  const ok = hasBrand && !hasDigit;
  return f(3, ok, ok ? `Username "${username}" sesuai.` : `Username "${username}" ${!hasBrand ? "tidak memuat nama merek" : "memuat angka"} (Mall: wajib memuat merek, tanpa angka/nama pemilik).`);
}

export function checkShopDescription(text: string, brand: Brand): Finding {
  const issues: string[] = [];
  const t = text.trim();
  if (!t) return f(5, false, "Deskripsi halaman toko kosong.");
  if (t.length > MALL_SHOP_DESC_MAX) issues.push(`${t.length} karakter (maks ${MALL_SHOP_DESC_MAX})`);
  if (!/official\s+store/i.test(t) || !/akun\s+resmi/i.test(t)) issues.push(`belum memuat "${BRAND_NAME[brand]} Official Store adalah akun resmi dari ${BRAND_NAME[brand]} di platform Shopee"`);
  if (!/(jam|hari|senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu|operasional|\d{1,2}[.:]\d{2})/i.test(t)) issues.push("belum memuat jam/hari operasional");
  const ext = mallDescriptionIssues(t, "scarf").filter((x) => x.includes("website"));
  issues.push(...ext);
  return f(5, !issues.length, issues.length ? `Deskripsi toko: ${issues.join("; ")}.` : "Deskripsi toko sesuai.");
}

export function checkSkuCount(total: number): Finding {
  if (total < MALL_MIN_SKU) return f(6, false, `${total} SKU aktif; Mall minimal ${MALL_MIN_SKU} (wajib ≥${MALL_REC_SKU} setelah naik Mall).`);
  if (total < MALL_REC_SKU) return f(6, true, `${total} SKU aktif (lolos minimal ${MALL_MIN_SKU}; rekomendasi ≥${MALL_REC_SKU}).`);
  return f(6, true, `${total} SKU aktif.`);
}

export interface MallItemFinding { item_id: number; name: string; issues: string[] }

/** Audit satu produk Shopee (data dari get_item_base_info) terhadap panduan Mall. */
export function auditProductMall(item: { item_id: number; item_name?: string; description?: string; image?: { image_url_list?: string[] } }, brand: Brand): MallItemFinding {
  const issues: string[] = [];
  const name = item.item_name ?? "";
  issues.push(...mallTitleIssues(name, brand).map((x) => `Nama: ${x}`));
  const desc = item.description ?? "";
  issues.push(...mallDescriptionIssues(desc, brand).map((x) => `Deskripsi: ${x}`));
  const photos = item.image?.image_url_list?.length ?? 0;
  if (photos < MALL_MIN_PHOTOS) issues.push(`Foto: ${photos} (Mall: minimal ${MALL_MIN_PHOTOS} foto/SKU)`);
  return { item_id: item.item_id, name, issues };
}

/** Deteksi duplikasi nama persis antar produk (Mall melarang duplikasi produk yang sama). */
export function duplicateNames(items: { item_id: number; item_name?: string }[]): { name: string; item_ids: number[] }[] {
  const m = new Map<string, number[]>();
  for (const i of items) { const k = (i.item_name ?? "").trim().toLowerCase(); if (k) m.set(k, [...(m.get(k) ?? []), i.item_id]); }
  return [...m].filter(([, ids]) => ids.length > 1).map(([name, item_ids]) => ({ name, item_ids }));
}

import type { ShopeeClient } from "./shopee";
import { brandOf } from "./scoring";
import * as products from "./products";

/** Audit toko + satu halaman produk terhadap panduan Mall. Field profil toko (get_profile) belum diverifikasi di sandbox; bagian yang gagal dibaca masuk `warnings`. */
export async function mallAudit(c: ShopeeClient, shopId: number, offset = 0) {
  const warnings: string[] = [];
  const info = (await c.get(shopId, "/api/v2/shop/get_shop_info")) as any;
  const shopName: string = info.shop_name ?? info.response?.shop_name ?? "";
  const brand = brandOf(shopName);
  const shop: Finding[] = [checkShopName(shopName, brand)];
  try {
    const p = ((await c.get(shopId, "/api/v2/shop/get_profile")) as any).response ?? {};
    if (p.username) shop.push(checkUsername(String(p.username), brand));
    else warnings.push("Username tidak terbaca dari get_profile; cek manual (aturan 3).");
    if (typeof p.description === "string") shop.push(checkShopDescription(p.description, brand));
    else warnings.push("Deskripsi toko tidak terbaca dari get_profile; cek manual (aturan 5).");
  } catch (e) {
    warnings.push(`get_profile gagal: ${e instanceof Error ? e.message : String(e)}`);
  }
  const page = await products.listItemIds(c, shopId, "NORMAL", offset, 50);
  if (page.total !== undefined) shop.push(checkSkuCount(page.total));
  const items = await products.getBaseInfo(c, shopId, page.ids);
  const audits = items.map((i) => auditProductMall({ item_id: i.item_id, item_name: i.item_name, description: products.descriptionText(i), image: i.image }, brand));
  return {
    shop_name: shopName, brand, shop_findings: shop, warnings,
    checked: audits.length, flagged: audits.filter((a) => a.issues.length).length,
    has_next: page.hasNext, next_offset: page.nextOffset,
    duplicates: duplicateNames(items),
    items: audits.filter((a) => a.issues.length),
    manual_checks: MALL_RULES.filter((r) => !r.otomatis).map((r) => `${r.no}. ${r.topik}: ${r.ketentuan}`),
  };
}
