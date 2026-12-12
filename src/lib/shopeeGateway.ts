/**
 * Gerbang umum ke Shopee Open Platform v2 untuk MCP: Claude bisa memanggil endpoint apa pun milik toko yang
 * sudah terhubung. Pengaman: path divalidasi (hanya /api/v2/<modul>/<aksi>), endpoint token/otorisasi diblokir,
 * baca (GET) langsung jalan, tulis (POST) wajib konfirmasi pengguna, aksi tak bisa dibatalkan wajib konfirmasi
 * kedua, semua tulis dicatat (audit log), token tidak pernah dikembalikan.
 */
import { KEYS, getStore } from "./store";

export type Kind = "read" | "write" | "destructive";
const PATH_RE = /^\/api\/v2\/[a-z_]+\/[a-z0-9_]+$/;
const BLOCKED = /^\/api\/v2\/(auth|public)\//; // token & endpoint level-partner
const DESTRUCTIVE = /(^|_)(delete|cancel|reject|ship|arrange|dispute|refund|offline|unlist|terminate|end|unbind|remove|clear)(_|$)/;

export function validatePath(path: string): string | null {
  if (!PATH_RE.test(path)) return "Path harus berbentuk /api/v2/<modul>/<aksi> (huruf kecil, angka, garis bawah).";
  if (BLOCKED.test(path)) return "Endpoint auth/public diblokir (token dikelola otomatis oleh sistem).";
  if (path === "/api/v2/media_space/upload_image" || path === "/api/v2/media_space/init_video_upload" || path.startsWith("/api/v2/media_space/upload_video")) return "Unggah file memakai tool khusus (propose_cover); gateway umum hanya JSON.";
  return null;
}

export function classify(method: "GET" | "POST", path: string): Kind {
  if (method === "GET") return "read";
  const action = path.split("/").pop() ?? "";
  return DESTRUCTIVE.test(action) ? "destructive" : "write";
}

export interface ApiEntry { m: "GET" | "POST"; path: string; note: string }
const e = (m: "GET" | "POST", path: string, note: string): ApiEntry => ({ m, path: `/api/v2/${path}`, note });
/** Katalog endpoint umum (dari dokumentasi Shopee v2; tidak lengkap, bukan jaminan izin app Anda mencakupnya). */
export const CATALOG: Record<string, ApiEntry[]> = {
  product: [
    e("GET", "product/get_item_list", "daftar item (item_status, offset, page_size)"), e("GET", "product/get_item_base_info", "info dasar item (item_id_list)"),
    e("GET", "product/get_item_extra_info", "view/sale/like"), e("GET", "product/get_model_list", "varian + harga + stok"),
    e("POST", "product/update_item", "ubah nama/deskripsi/gambar/atribut"), e("POST", "product/update_price", "ubah harga per model"),
    e("POST", "product/update_stock", "ubah stok per model"), e("POST", "product/add_item", "buat produk"), e("POST", "product/delete_item", "hapus produk"),
    e("POST", "product/unlist_item", "tampil/sembunyikan produk"), e("GET", "product/get_category", "kategori"), e("GET", "product/get_attribute_tree", "atribut kategori"),
    e("POST", "product/init_tier_variation", "buat variasi"), e("POST", "product/update_tier_variation", "ubah variasi"), e("POST", "product/add_model", "tambah model"),
    e("GET", "product/search_item", "cari item (item_name, status)"), e("GET", "product/get_comment", "ulasan produk"), e("POST", "product/reply_comment", "balas ulasan"),
    e("GET", "product/get_boosted_list", "produk yang di-boost"), e("POST", "product/boost_item", "boost produk"),
  ],
  order: [
    e("GET", "order/get_order_list", "daftar pesanan (time_range_field, time_from, time_to, order_status)"), e("GET", "order/get_order_detail", "detail pesanan (order_sn_list, response_optional_fields)"),
    e("POST", "order/cancel_order", "batalkan pesanan"), e("POST", "order/handle_buyer_cancellation", "terima/tolak pembatalan pembeli"), e("POST", "order/split_order", "pecah pesanan"),
    e("GET", "order/get_shipment_list", "pesanan siap kirim"), e("POST", "order/set_note", "catatan penjual"),
  ],
  logistics: [
    e("GET", "logistics/get_channel_list", "kurir"), e("GET", "logistics/get_shipping_parameter", "parameter kirim"), e("POST", "logistics/ship_order", "atur pengiriman"),
    e("GET", "logistics/get_tracking_number", "nomor resi"), e("POST", "logistics/create_shipping_document", "buat dokumen/label"), e("GET", "logistics/download_shipping_document", "unduh label"),
    e("GET", "logistics/get_tracking_info", "riwayat tracking"),
  ],
  returns: [
    e("GET", "returns/get_return_list", "daftar retur"), e("GET", "returns/get_return_detail", "detail retur"), e("POST", "returns/confirm", "setujui retur"),
    e("POST", "returns/dispute", "ajukan sengketa"), e("POST", "returns/offer", "tawarkan solusi"),
  ],
  payment: [
    e("GET", "payment/get_escrow_detail", "rincian pembayaran pesanan"), e("GET", "payment/get_escrow_list", "daftar escrow"), e("GET", "payment/get_wallet_transaction_list", "mutasi saldo"),
  ],
  shop: [e("GET", "shop/get_shop_info", "info toko"), e("GET", "shop/get_profile", "profil toko"), e("POST", "shop/update_profile", "ubah profil"), e("GET", "shop/get_warehouse_detail", "gudang")],
  discount: [
    e("GET", "discount/get_discount_list", "diskon toko"), e("GET", "discount/get_discount", "detail diskon"), e("POST", "discount/add_discount", "buat diskon"),
    e("POST", "discount/add_discount_item", "tambah item diskon"), e("POST", "discount/delete_discount", "hapus diskon"), e("POST", "discount/end_discount", "akhiri diskon"),
  ],
  voucher: [
    e("GET", "voucher/get_voucher_list", "daftar voucher"), e("GET", "voucher/get_voucher", "detail voucher"), e("POST", "voucher/add_voucher", "buat voucher"),
    e("POST", "voucher/update_voucher", "ubah voucher"), e("POST", "voucher/end_voucher", "akhiri voucher"), e("POST", "voucher/delete_voucher", "hapus voucher"),
  ],
  shop_flash_sale: [
    e("GET", "shop_flash_sale/get_time_slot_id", "slot waktu"), e("GET", "shop_flash_sale/get_shop_flash_sale_list", "daftar flash sale"), e("POST", "shop_flash_sale/create_shop_flash_sale", "buat flash sale"),
    e("POST", "shop_flash_sale/add_shop_flash_sale_items", "tambah item. Body: {flash_sale_id, items:[{item_id, purchase_limit (0=tanpa batas), item_input_promo_price, item_stock} atau {item_id, purchase_limit, models:[{model_id, input_promo_price, stock}]}]}"), e("POST", "shop_flash_sale/delete_shop_flash_sale", "hapus flash sale"),
  ],
  bundle_deal: [e("GET", "bundle_deal/get_bundle_deal_list", "bundle deal"), e("POST", "bundle_deal/add_bundle_deal", "buat bundle deal"), e("POST", "bundle_deal/end_bundle_deal", "akhiri")],
  add_on_deal: [e("GET", "add_on_deal/get_add_on_deal_list", "add-on deal"), e("POST", "add_on_deal/add_add_on_deal", "buat add-on deal"), e("POST", "add_on_deal/end_add_on_deal", "akhiri")],
  ads: [
    e("GET", "ads/get_total_balance", "saldo iklan"), e("GET", "ads/get_all_cpc_ads_daily_performance", "performa harian iklan CPC"), e("GET", "ads/get_product_level_campaign_id_list", "daftar kampanye produk"),
    e("GET", "ads/get_product_campaign_daily_performance", "performa kampanye harian"), e("POST", "ads/edit_manual_product_ads", "ubah iklan manual"),
  ],
  sellerchat: [
    e("GET", "sellerchat/get_conversation_list", "daftar percakapan"), e("GET", "sellerchat/get_message", "isi percakapan"), e("POST", "sellerchat/send_message", "kirim pesan ke pembeli"),
    e("GET", "sellerchat/get_unread_conversation_count", "jumlah belum dibaca"),
  ],
  account_health: [e("GET", "account_health/get_shop_performance", "performa toko"), e("GET", "account_health/get_metric_source_detail", "detail metrik"), e("GET", "account_health/shop_penalty", "penalti")],
  shop_category: [e("GET", "shop_category/get_shop_category_list", "kategori toko"), e("POST", "shop_category/add_shop_category", "tambah kategori toko")],
  top_picks: [e("GET", "top_picks/get_top_picks_list", "top picks"), e("POST", "top_picks/add_top_picks", "tambah top picks")],
  first_mile: [e("GET", "first_mile/get_channel_list", "first mile"), e("GET", "first_mile/get_unbind_order_list", "pesanan belum terikat")],
  media_space: [e("GET", "media_space/get_video_upload_result", "status unggah video")],
};

export function searchCatalog(q?: string, module?: string) {
  const mod = module ? CATALOG[module] ?? [] : Object.values(CATALOG).flat();
  const t = (q ?? "").toLowerCase();
  const rows = t ? mod.filter((x) => `${x.path} ${x.note}`.toLowerCase().includes(t)) : mod;
  return { modules: Object.keys(CATALOG), count: rows.length, endpoints: rows.slice(0, 120).map((x) => ({ ...x, kind: classify(x.m, x.path) })) };
}

const MAX_CHARS = 60_000;
export function trim(data: unknown): { data: unknown; truncated: boolean } {
  const s = JSON.stringify(data);
  if (s.length <= MAX_CHARS) return { data, truncated: false };
  return { data: { preview: s.slice(0, MAX_CHARS) }, truncated: true };
}

export async function audit(entry: { path: string; shop_id: number; kind: Kind; body?: unknown; ok: boolean; error?: string }) {
  const id = `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
  await getStore().hset(KEYS.shopeeApiLog, id, { id, at: new Date().toISOString(), ...entry, body: JSON.stringify(entry.body ?? null).slice(0, 2000) });
  return id;
}
