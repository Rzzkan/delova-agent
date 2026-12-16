/** Definisi tool MCP yang dilihat Claude. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as bulk from "./bulk";
import { loadConfig, loadTikTokConfig, tiktokConfigured } from "./config";
import * as queue from "./queue";
import * as flash from "./flashSale";
import * as products from "./products";
import * as seo from "./seo";
import { ShopeeClient } from "./shopee";
import { TikTokClient } from "./tiktok";
import * as ttProducts from "./tiktokProducts";
import * as ttPromo from "./tiktokPromo";
import * as proposals from "./proposals";
import { buildReport } from "./analytics";
import { insightFor, llmReady, resolveLlmConfig } from "./llm";
import { scoreDescription, scoreTitle } from "./scoring";

const shopId = z
  .number()
  .int()
  .optional()
  .describe("ID toko. Boleh dikosongkan bila hanya satu toko terhubung; panggil list_shops untuk melihat daftar.");

const change = z.object({
  item_id: z.number().int(),
  name: z.string().optional().describe("Nama produk baru (20-120 karakter)"),
  description: z.string().optional().describe("Deskripsi baru (maks 3000 karakter)"),
});

const flashItem = z.object({
  item_id: z.number().int(),
  purchase_limit: z.number().int().min(0).describe("Batas beli per pembeli (0 = tanpa batas)"),
  item_input_promo_price: z.number().optional().describe("Harga promo (produk tanpa varian)"),
  item_stock: z.number().int().optional(),
  models: z
    .array(z.object({ model_id: z.number().int(), input_promo_price: z.number(), stock: z.number().int() }))
    .optional()
    .describe("Varian & harga promo masing-masing"),
});

const ttShopId = z
  .string()
  .optional()
  .describe("ID toko TikTok (string). Boleh dikosongkan bila hanya satu toko terhubung; panggil tiktok_list_shops.");

const queueChange = z.object({
  item_id: z.union([z.number().int(), z.string()]).describe("Shopee: item_id angka. TikTok: product id sebagai STRING"),
  name: z.string().optional().describe("Nama produk baru (Shopee 20-120, TikTok 25-255 karakter)"),
  description: z.string().optional().describe("Deskripsi baru (Shopee maks 3000; TikTok maks 10000, boleh HTML sederhana)"),
});

const promoSku = z.object({
  id: z.string().describe("ID produk (atau ID SKU bila di dalam skus)"),
  activity_price_amount: z.union([z.number(), z.string()]).optional().describe("Harga promo (IDR, bilangan bulat) untuk FIXED_PRICE / FLASH_SALE"),
  discount_percent: z.number().optional().describe("Persen diskon (0-100) untuk DIRECT_DISCOUNT"),
  quantity_limit: z.number().int().optional().describe("Stok promo (wajib untuk FLASH_SALE)"),
  quantity_per_user: z.number().int().optional().describe("Batas beli per pembeli (wajib untuk FLASH_SALE)"),
});
const promoProduct = promoSku.extend({ skus: z.array(promoSku).optional().describe("Isi untuk promo per varian/SKU") });

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] };
}

function fail(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return { isError: true, content: [{ type: "text" as const, text: `Error: ${msg}` }] };
}

export function registerTools(
  server: McpServer,
  mkClient: () => ShopeeClient = () => new ShopeeClient(),
  mkTikTok: () => TikTokClient = () => new TikTokClient(),
) {
  let client: ShopeeClient | null = null;
  const c = () => (client ??= mkClient());
  let ttClient: TikTokClient | null = null;
  const t = () => {
    if (!tiktokConfigured(loadTikTokConfig())) {
      throw new Error("TikTok Shop belum dikonfigurasi di server: isi TIKTOK_APP_KEY, TIKTOK_APP_SECRET, TIKTOK_SERVICE_ID di file .env lalu jalankan ulang container.");
    }
    return (ttClient ??= mkTikTok());
  };
  const ttool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    fn: (args: z.infer<z.ZodObject<S>>, shop: () => Promise<string>) => Promise<unknown>,
  ) =>
    server.tool(name, description, shape, (async (args: any) => {
      try {
        return ok(await fn(args, () => t().resolveShop(args.shop_id)));
      } catch (e) {
        return fail(e);
      }
    }) as any);

  /** Bungkus handler: resolusi toko + penanganan error seragam. */
  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    fn: (args: z.infer<z.ZodObject<S>>, shop: () => Promise<number>) => Promise<unknown>,
  ) =>
    server.tool(name, description, shape, (async (args: any) => {
      try {
        return ok(await fn(args, () => c().resolveShop(args.shop_id)));
      } catch (e) {
        return fail(e);
      }
    }) as any);

  tool("list_shops", "Daftar toko Shopee yang sudah terhubung (Wardrobe, Kids, Scarf, dst).", {}, async () =>
    (await c().shops()).map((s) => ({ shop_id: s.shop_id, shop_name: s.shop_name ?? null })),
  );

  tool("shop_info", "Info toko (nama, status, region) untuk mengecek koneksi.", { shop_id: shopId }, async (_a, shop) =>
    c().get(await shop(), "/api/v2/shop/get_shop_info"),
  );

  tool(
    "list_products",
    "Daftar produk toko (id, nama, deskripsi dipotong 300 karakter). Paginasi lewat offset. Gunakan get_products untuk deskripsi lengkap.",
    {
      shop_id: shopId,
      status: z.enum(["NORMAL", "UNLIST", "BANNED", "REVIEWING"]).default("NORMAL"),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(50),
      name_contains: z.string().optional().describe("Filter nama (case-insensitive), diterapkan setelah ambil halaman"),
    },
    async (a, shop) => {
      const sid = await shop();
      const page = await products.listItemIds(c(), sid, a.status, a.offset, a.limit);
      let items = (await products.getBaseInfo(c(), sid, page.ids)).map(products.slim);
      if (a.name_contains) items = items.filter((i) => i.item_name.toLowerCase().includes(a.name_contains!.toLowerCase()));
      return {
        total_in_shop: page.total,
        has_next: page.hasNext,
        next_offset: page.nextOffset,
        items: items.map((i) => ({ ...i, description: i.description.slice(0, 300) })),
      };
    },
  );

  tool(
    "get_products",
    "Detail lengkap produk (nama + deskripsi penuh) berdasarkan item_id, maks 50.",
    { shop_id: shopId, item_ids: z.array(z.number().int()).min(1).max(50) },
    async (a, shop) => (await products.getBaseInfo(c(), await shop(), a.item_ids)).map(products.slim),
  );

  tool(
    "seo_audit",
    "Audit SEO judul & deskripsi satu halaman produk (maks 50). Hanya mengembalikan produk bermasalah. Ulangi dengan next_offset untuk halaman berikutnya.",
    {
      shop_id: shopId,
      status: z.enum(["NORMAL", "UNLIST"]).default("NORMAL"),
      offset: z.number().int().min(0).default(0),
    },
    async (a, shop) => {
      const sid = await shop();
      const page = await products.listItemIds(c(), sid, a.status, a.offset, 50);
      const audits = (await products.getBaseInfo(c(), sid, page.ids)).map((i) => seo.auditItem(products.slim(i)));
      return {
        checked: audits.length,
        flagged: audits.filter((x) => x.issues.length).length,
        has_next: page.hasNext,
        next_offset: page.nextOffset,
        items: audits.filter((x) => x.issues.length),
      };
    },
  );

  tool(
    "mall_audit",
    "Audit kesiapan Shopee Mall (Panduan Toko dan Produk Shopee Mall): nama toko 'Official Store', username, deskripsi toko (maks 500 karakter, jam operasional), jumlah SKU (min 10, rekomendasi 25), lalu per produk: nama 4-10 kata Title Case tanpa spam, deskripsi min 15 kata tanpa info e-commerce lain + size chart, min 3 foto. Maks 50 produk per panggilan (next_offset untuk lanjut). Aturan yang tak bisa dicek via API ada di manual_checks.",
    { shop_id: shopId, offset: z.number().int().min(0).default(0) },
    async (a, shop) => (await import("./mall")).mallAudit(c(), await shop(), a.offset),
  );

  tool(
    "mall_panduan",
    "Tampilkan 12 aturan Panduan Toko dan Produk Shopee Mall yang dipakai sistem (mana yang diperiksa otomatis dan mana manual).",
    {},
    async () => { const m = await import("./mall"); return { tanggal_penerapan: (await import("./rubric")).MALL_GUIDE_DATE, aturan: m.MALL_RULES }; },
  );

  tool(
    "preview_product_changes",
    "Validasi & pratinjau perubahan nama/deskripsi tanpa menulis ke Shopee. Selalu panggil ini sebelum apply.",
    { shop_id: shopId, changes: z.array(change).min(1).max(100) },
    async (a, shop) => bulk.previewChanges(c(), await shop(), a.changes),
  );

  tool(
    "apply_product_changes",
    `Terapkan perubahan nama/deskripsi LANGSUNG untuk jumlah kecil (maks ${bulk.MAX_APPLY_PER_CALL} produk per panggilan). Untuk lebih dari itu gunakan queue_enqueue. Default dry_run=true. Set dry_run=false HANYA setelah pengguna menyetujui preview. Backup otomatis; kembalikan lewat rollback_changes dengan backup_id.`,
    { shop_id: shopId, changes: z.array(change).min(1).max(100), dry_run: z.boolean().default(true) },
    async (a, shop) => bulk.applyChanges(c(), await shop(), a.changes, a.dry_run),
  );

  tool(
    "list_backups",
    "Daftar 20 backup terakhir hasil apply_product_changes.",
    {},
    async () => bulk.listBackups(),
  );

  tool(
    "rollback_changes",
    `Pulihkan nama/deskripsi dari backup (maks ${bulk.MAX_APPLY_PER_CALL} produk per panggilan; isi item_ids untuk sebagian).`,
    { backup_id: z.string(), item_ids: z.array(z.number().int()).optional() },
    async (a) => bulk.rollback(c(), a.backup_id, a.item_ids),
  );


  // ------------------------------------------------------------ antrian edit massal

  server.tool(
    "queue_enqueue",
    `Masukkan perubahan nama/deskripsi ke ANTRIAN untuk jumlah besar (hingga ${queue.MAX_JOB_ITEMS} produk per job; ${queue.MAX_PER_ENQUEUE} per panggilan). ` +
      "platform: 'shopee' (default) atau 'tiktok' (TikTok Shop; product id harus string). " +
      "Panggilan pertama tanpa job_id membuat job (status draft) dan mengembalikan job_id; panggil lagi dengan job_id yang sama untuk menambah produk. " +
      "Perubahan yang melanggar batas marketplace ditolak dan dilaporkan di 'rejected'. Set start=true pada panggilan terakhir (atau pakai queue_control start) setelah pengguna menyetujui. " +
      "Worker memproses otomatis di latar belakang (Shopee ~90 produk/menit, TikTok ~35); pantau dengan queue_status.",
    {
      platform: z.enum(["shopee", "tiktok"]).default("shopee"),
      shop_id: z.union([z.number().int(), z.string()]).optional().describe("ID toko; boleh kosong bila hanya satu toko terhubung di platform itu"),
      changes: z.array(queueChange).min(1).max(queue.MAX_PER_ENQUEUE),
      job_id: z.string().optional().describe("Isi untuk menambah ke job draft yang sudah ada"),
      label: z.string().optional().describe("Nama job, mis. 'SEO kebaya batch 1'"),
      start: z.boolean().default(false).describe("true = langsung jalankan setelah menambahkan"),
    },
    (async (a: any) => {
      try {
        const shop = a.platform === "tiktok" ? await t().resolveShop(a.shop_id) : await c().resolveShop(a.shop_id === undefined ? undefined : Number(a.shop_id));
        const added = await queue.enqueue({ shopId: shop, platform: a.platform, changes: a.changes, jobId: a.job_id, label: a.label });
        if (!a.start || added.total_in_job === 0) return ok(added);
        const started = await queue.control(added.job_id, "start");
        await queue.scheduleKick(loadConfig());
        return ok({ ...added, ...started });
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );

  tool(
    "queue_control",
    "Kendalikan job antrian. start: mulai job draft. pause/resume: jeda/lanjutkan. cancel: batalkan sisa (yang sudah terubah tetap). " +
      "retry_failed: antrekan ulang produk yang gagal. rollback: buat job baru yang memulihkan nama/deskripsi asli semua produk yang sudah berhasil diubah job ini.",
    { job_id: z.string(), action: z.enum(["start", "pause", "resume", "cancel", "retry_failed", "rollback"]) },
    async (a) => {
      const r = await queue.control(a.job_id, a.action);
      if (["start", "resume", "retry_failed", "rollback"].includes(a.action)) await queue.scheduleKick(loadConfig());
      return r;
    },
  );

  tool(
    "queue_status",
    "Status satu job: jumlah selesai/gagal/menunggu, estimasi menit, alasan jeda, dan contoh produk gagal beserta error-nya.",
    { job_id: z.string() },
    async (a) => queue.status(a.job_id),
  );

  tool("queue_list", "Daftar job antrian terbaru beserta progresnya.", {}, async () => queue.listJobs());

  tool(
    "queue_run",
    "Jalankan worker secara manual selama ~30 detik dan kembalikan hasilnya. Pakai ini hanya bila queue_status menunjukkan job 'queued' " +
      "tetapi tidak maju (worker otomatis tidak berjalan). Panggil berulang sampai more=false.",
    {},
    async () => queue.runSlice(c(), 30_000, tiktokConfigured(loadTikTokConfig()) ? t() : undefined),
  );

  tool(
    "flash_sale_time_slots",
    "Slot waktu flash sale yang tersedia (timeslot_id dipakai untuk membuat flash sale).",
    { shop_id: shopId, days_ahead: z.number().int().min(1).max(30).default(7) },
    async (a, shop) => flash.timeSlots(c(), await shop(), a.days_ahead),
  );

  tool(
    "flash_sale_list",
    "Daftar flash sale toko. kind: 0 semua, 1 akan datang, 2 berlangsung, 3 selesai.",
    { shop_id: shopId, kind: z.number().int().min(0).max(3).default(0) },
    async (a, shop) => flash.listSales(c(), await shop(), a.kind),
  );

  tool(
    "flash_sale_detail",
    "Detail satu flash sale beserta item di dalamnya.",
    { shop_id: shopId, flash_sale_id: z.number().int() },
    async (a, shop) => {
      const sid = await shop();
      return { sale: await flash.getSale(c(), sid, a.flash_sale_id), items: await flash.getItems(c(), sid, a.flash_sale_id) };
    },
  );

  tool(
    "flash_sale_create",
    "Buat flash sale pada slot waktu lalu tambahkan item. Default dry_run=true; set false hanya setelah pengguna setuju.",
    {
      shop_id: shopId,
      timeslot_id: z.number().int(),
      items: z.array(flashItem).min(1),
      dry_run: z.boolean().default(true),
    },
    async (a, shop) => {
      const errors = flash.validateItems(a.items);
      if (errors.length || a.dry_run) {
        return { dry_run: a.dry_run, errors, timeslot_id: a.timeslot_id, item_count: a.items.length };
      }
      const sid = await shop();
      const sale = await flash.createSale(c(), sid, a.timeslot_id);
      try {
        return { flash_sale_id: sale.flash_sale_id, add_items: await flash.addItems(c(), sid, sale.flash_sale_id, a.items) };
      } catch (err) {
        throw new Error(
          `Flash sale ${sale.flash_sale_id} SUDAH dibuat (kosong) tetapi gagal menambah item: ${(err as Error).message}. ` +
            `Coba lagi dengan nama field resmi (flash_sale_id, models[].input_promo_price, item_input_promo_price) atau hapus lewat flash_sale_delete.`,
        );
      }
    },
  );

  tool(
    "flash_sale_set_status",
    "Aktifkan atau nonaktifkan flash sale.",
    { shop_id: shopId, flash_sale_id: z.number().int(), enable: z.boolean() },
    async (a, shop) => flash.setStatus(c(), await shop(), a.flash_sale_id, a.enable),
  );

  tool(
    "flash_sale_delete",
    "Hapus flash sale. Hanya berjalan bila confirm=true; minta persetujuan pengguna dulu.",
    { shop_id: shopId, flash_sale_id: z.number().int(), confirm: z.boolean().default(false) },
    async (a, shop) => {
      if (!a.confirm) throw new Error("Set confirm=true setelah pengguna menyetujui penghapusan.");
      return flash.deleteSale(c(), await shop(), a.flash_sale_id);
    },
  );


  tool(
    "sales_traffic_report",
    "Laporan penjualan, traffic produk, retur, dan iklan satu toko Shopee untuk 7/14/30 hari: omzet, pesanan, ROAS/ACOS, produk terlaris, produk TRAFFIC BAGUS TAPI KONVERSI JELEK, dan retur tertinggi. Konversi = terjual ÷ dilihat seumur produk (Shopee tidak memberi funnel per periode). Bagian yang gagal ada di warnings. with_ai=true menambah insight dari model AI yang diatur server (Kenari).",
    { shop_id: shopId, days: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(7), refresh: z.boolean().default(false), with_ai: z.boolean().default(false) },
    async (a, shop) => {
      const report = await buildReport(c(), await shop(), a.days, { force: a.refresh });
      if (!a.with_ai) return report;
      const llm = await resolveLlmConfig();
      if (!llmReady(llm)) return { ...report, insight_error: "Model AI belum diatur (menu Pengaturan AI di dashboard)." };
      return { ...report, insight: await insightFor(report, { fresh: a.refresh, cfg: llm }) };
    },
  );

  // ------------------------------------------------------------ TikTok Shop

  ttool("tiktok_list_shops", "Daftar toko TikTok Shop yang sudah terhubung (id, nama, region).", {}, async () =>
    (await t().shops()).map((s) => ({ shop_id: s.shop_id, shop_name: s.shop_name ?? null, region: s.region ?? null })),
  );

  ttool(
    "tiktok_list_products",
    "Daftar produk TikTok Shop (id string, judul, status). Paginasi lewat page_token. Gunakan tiktok_get_products untuk deskripsi.",
    {
      shop_id: ttShopId,
      status: z.enum(["ALL", "DRAFT", "PENDING", "FAILED", "ACTIVATE", "SELLER_DEACTIVATED", "PLATFORM_DEACTIVATED", "FREEZE", "DELETED"]).default("ACTIVATE"),
      page_token: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(50),
      name_contains: z.string().optional().describe("Filter judul (case-insensitive), diterapkan setelah ambil halaman"),
    },
    async (a, shop) => {
      const r = await ttProducts.searchProducts(t(), await shop(), { status: a.status === "ALL" ? undefined : a.status, pageToken: a.page_token, pageSize: a.limit });
      const items = a.name_contains ? r.items.filter((i: any) => i.item_name.toLowerCase().includes(a.name_contains!.toLowerCase())) : r.items;
      return { total_in_shop: r.total, next_page_token: r.nextPageToken ?? null, items };
    },
  );

  ttool(
    "tiktok_get_products",
    "Detail produk TikTok Shop (judul + deskripsi HTML penuh) berdasarkan product id, maks 10 per panggilan.",
    { shop_id: ttShopId, item_ids: z.array(z.string()).min(1).max(10) },
    async (a, shop) => ttProducts.getMany(t(), await shop(), a.item_ids),
  );

  ttool(
    "tiktok_seo_audit",
    "Audit SEO judul & deskripsi satu halaman produk TikTok Shop (maks 20; tiap produk 1 panggilan detail). Hanya mengembalikan yang bermasalah. Lanjutkan dengan next_page_token.",
    {
      shop_id: ttShopId,
      status: z.enum(["ACTIVATE", "SELLER_DEACTIVATED"]).default("ACTIVATE"),
      page_token: z.string().optional(),
      limit: z.number().int().min(1).max(20).default(20),
    },
    async (a, shop) => {
      const sid = await shop();
      const page = await ttProducts.searchProducts(t(), sid, { status: a.status, pageToken: a.page_token, pageSize: a.limit });
      const rows = await ttProducts.getMany(t(), sid, page.items.map((i: any) => i.item_id));
      const audits = rows.map((r) => seo.auditItem({ item_id: r.item_id, item_name: r.item_name, description: ttProducts.strip(r.description) }, seo.TIKTOK_LIMITS));
      return {
        checked: audits.length,
        flagged: audits.filter((x) => x.issues.length).length,
        next_page_token: page.nextPageToken ?? null,
        items: audits.filter((x) => x.issues.length),
      };
    },
  );

  ttool(
    "tiktok_preview_changes",
    "Validasi & pratinjau perubahan judul/deskripsi TikTok Shop (membandingkan dengan isi toko saat ini) tanpa menulis. Maks 20 produk. Untuk menerapkan, pakai queue_enqueue dengan platform='tiktok'.",
    { shop_id: ttShopId, changes: z.array(queueChange).min(1).max(20) },
    async (a, shop) => {
      const sid = await shop();
      const cur = new Map((await ttProducts.getMany(t(), sid, a.changes.map((x) => String(x.item_id)))).map((r) => [r.item_id, r]));
      return a.changes.map((ch) => {
        const id = String(ch.item_id);
        const now = cur.get(id);
        const errors = seo.blockingErrors(ch.name, ch.description, seo.TIKTOK_LIMITS);
        if (!now) errors.push("produk tidak ditemukan di toko");
        return {
          item_id: id,
          errors,
          name: ch.name === undefined ? undefined : { before: now?.item_name, after: ch.name, seo_notes: seo.validateTitle(ch.name, seo.TIKTOK_LIMITS) },
          description_changed: ch.description !== undefined && ch.description !== now?.description,
          will_apply: errors.length === 0 && (ch.name !== now?.item_name || (ch.description !== undefined && ch.description !== now?.description)),
        };
      });
    },
  );

  const when = (iso: string, label: string) => {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) throw new Error(`${label}: format waktu tidak valid. Contoh: 2026-11-11T12:00:00+07:00`);
    return Math.floor(ms / 1000);
  };

  ttool(
    "tiktok_promotion_list",
    "Daftar aktivitas promosi TikTok Shop (diskon, harga tetap, flash sale).",
    {
      shop_id: ttShopId,
      status: z.enum(["NOT_START", "ONGOING", "EXPIRED", "DEACTIVATED"]).optional(),
      activity_type: z.enum(ttPromo.ACTIVITY_TYPES as [string, ...string[]]).optional(),
      page_token: z.string().optional(),
    },
    async (a, shop) => ttPromo.listActivities(t(), await shop(), { status: a.status, type: a.activity_type as ttPromo.ActivityType | undefined, pageToken: a.page_token }),
  );

  ttool(
    "tiktok_promotion_detail",
    "Detail satu aktivitas promosi beserta produknya.",
    { shop_id: ttShopId, activity_id: z.string() },
    async (a, shop) => ttPromo.getActivity(t(), await shop(), a.activity_id),
  );

  ttool(
    "tiktok_promotion_create",
    "Buat promosi TikTok Shop lalu tambahkan produk. activity_type: DIRECT_DISCOUNT (isi discount_percent), FIXED_PRICE (activity_price_amount), FLASH_SALE (harga + quantity_limit + quantity_per_user). " +
      "Waktu dalam ISO dengan zona (mis. 2026-11-11T12:00:00+07:00). Default dry_run=true; set false hanya setelah pengguna menyetujui. Maks 50 produk.",
    {
      shop_id: ttShopId,
      title: z.string().describe("Judul promosi (maks 50 karakter)"),
      activity_type: z.enum(ttPromo.ACTIVITY_TYPES as [string, ...string[]]),
      begin_time: z.string(),
      end_time: z.string(),
      products: z.array(promoProduct).min(1).max(ttPromo.MAX_PROMO_PRODUCTS),
      dry_run: z.boolean().default(true),
    },
    async (a, shop) => {
      const input: ttPromo.PromoInput = {
        title: a.title,
        activity_type: a.activity_type as ttPromo.ActivityType,
        begin_time: when(a.begin_time, "begin_time"),
        end_time: when(a.end_time, "end_time"),
        products: a.products,
      };
      const errors = ttPromo.validatePromo(input);
      if (errors.length || a.dry_run) return { dry_run: a.dry_run, errors, product_count: a.products.length, request_body: ttPromo.productsBody(a.products) };
      const sid = await shop();
      const created = await ttPromo.createActivity(t(), sid, input);
      if (!created.activity_id) throw new Error("TikTok tidak mengembalikan activity_id: " + JSON.stringify(created.raw));
      try {
        return { activity_id: created.activity_id, add_products: await ttPromo.addProducts(t(), sid, created.activity_id, a.products) };
      } catch (e) {
        throw new Error(`Promosi ${created.activity_id} sudah dibuat tetapi penambahan produk gagal (${e instanceof Error ? e.message : e}). Coba tiktok_promotion_add_products, atau nonaktifkan dengan tiktok_promotion_deactivate.`);
      }
    },
  );

  ttool(
    "tiktok_promotion_add_products",
    "Tambah/perbarui produk pada promosi yang sudah ada (maks 50). Default dry_run=true.",
    { shop_id: ttShopId, activity_id: z.string(), activity_type: z.enum(ttPromo.ACTIVITY_TYPES as [string, ...string[]]), products: z.array(promoProduct).min(1).max(ttPromo.MAX_PROMO_PRODUCTS), dry_run: z.boolean().default(true) },
    async (a, shop) => {
      const errors = ttPromo.validatePromo({ title: "x", activity_type: a.activity_type as ttPromo.ActivityType, begin_time: Number.MAX_SAFE_INTEGER - 1, end_time: Number.MAX_SAFE_INTEGER, products: a.products });
      if (errors.length || a.dry_run) return { dry_run: a.dry_run, errors, request_body: ttPromo.productsBody(a.products) };
      return ttPromo.addProducts(t(), await shop(), a.activity_id, a.products);
    },
  );

  ttool(
    "tiktok_promotion_remove_products",
    "Keluarkan produk dari promosi. Hanya berjalan bila confirm=true.",
    { shop_id: ttShopId, activity_id: z.string(), product_ids: z.array(z.string()).min(1), confirm: z.boolean().default(false) },
    async (a, shop) => {
      if (!a.confirm) throw new Error("Set confirm=true setelah pengguna menyetujui.");
      return ttPromo.removeProducts(t(), await shop(), a.activity_id, a.product_ids);
    },
  );

  ttool(
    "tiktok_promotion_deactivate",
    "Nonaktifkan promosi. Hanya berjalan bila confirm=true; minta persetujuan pengguna dulu.",
    { shop_id: ttShopId, activity_id: z.string(), confirm: z.boolean().default(false) },
    async (a, shop) => {
      if (!a.confirm) throw new Error("Set confirm=true setelah pengguna menyetujui.");
      return ttPromo.deactivate(t(), await shop(), a.activity_id);
    },
  );

  // ------------------------------------------------------------ Usulan perubahan (disetujui di dashboard)

  server.tool(
    "propose_changes",
    "Ajukan perubahan judul/deskripsi produk (Shopee atau TikTok) untuk DISETUJUI manusia di dashboard (menu Persetujuan). TIDAK menulis ke marketplace. Maks 40 produk per panggilan. Hasil memuat skor SEO sebelum/sesudah (judul, deskripsi) dan produk yang dilewati beserta alasannya. Usulan dikelompokkan per brand di dashboard untuk persetujuan massal.",
    {
      platform: z.enum(["shopee", "tiktok"]),
      shop_id: z.union([z.number().int(), z.string()]).optional().describe("ID toko; kosong bila hanya satu toko terhubung"),
      changes: z.array(queueChange.extend({ note: z.string().max(300).optional().describe("Alasan singkat perubahan, tampil di dashboard") })).min(1).max(40),
    },
    (async (a: any) => {
      try {
        const clients = { shopee: c(), tiktok: tiktokConfigured(loadTikTokConfig()) ? t() : undefined };
        const platform = a.platform as "shopee" | "tiktok";
        const sid = platform === "shopee" ? String(await c().resolveShop(a.shop_id === undefined ? undefined : Number(a.shop_id))) : await t().resolveShop(a.shop_id === undefined ? undefined : String(a.shop_id));
        const shops = platform === "shopee" ? await c().shops() : await t().shops();
        const name = (shops as any[]).find((x) => String(x.shop_id) === sid)?.shop_name ?? null;
        const r = await proposals.createProposals(clients, platform, sid, name, a.changes);
        return ok({
          created: r.created.length,
          skipped: r.skipped,
          proposals: r.created.map((p) => ({ id: p.id, brand: p.brand, product_id: p.product_id, score_before: p.before.total, score_after: p.after.total, title: `${p.before.title.score}→${p.after.title.score}`, description: `${p.before.desc.score}→${p.after.desc.score}` })),
          next: "Minta pengguna membuka dashboard > Persetujuan untuk menyetujui.",
        });
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );

  const shopeeShop = async (shop_id: unknown) => {
    const sid = String(await c().resolveShop(shop_id === undefined ? undefined : Number(shop_id)));
    const name = ((await c().shops()) as any[]).find((x) => String(x.shop_id) === sid)?.shop_name ?? null;
    return { sid, name, clients: { shopee: c() } as any };
  };
  server.tool(
    "propose_images",
    "Ajukan perubahan GAMBAR produk Shopee (cover, tambah foto, sisipkan, atau ganti semua) secara massal, untuk DISETUJUI di dashboard (Persetujuan). TIDAK menulis ke Shopee. Tiap item: item_id + image_urls (HTTPS publik; mis. get_image_public_url dari Delova Studio) + mode: cover (ganti gambar pertama, 1 URL), append (tambah di akhir), insert (sisipkan di position, mulai 0), replace_all (ganti seluruh galeri). Syarat tiap gambar: JPG/PNG, persegi 1:1, minimal 500 px (Panduan Shopee Mall), maks 10 MB; maks 9 gambar per produk. Saat disetujui gambar diunggah dan daftar gambar diperbarui; bisa dibatalkan (daftar lama dikembalikan). Untuk visual lain (foto variasi, gambar deskripsi, logo/banner toko) pakai shopee_upload_image lalu shopee_api_call.",
    { shop_id: z.union([z.number().int(), z.string()]).optional(), changes: z.array(z.object({ item_id: z.union([z.number().int(), z.string()]), mode: z.enum(["cover", "append", "insert", "replace_all"]).default("cover"), image_urls: z.array(z.string().url()).min(1).max(9), position: z.number().int().min(0).max(8).optional(), note: z.string().max(300).optional() })).min(1).max(40) },
    (async (a: any) => {
      try {
        const { sid, name, clients } = await shopeeShop(a.shop_id);
        const r = await proposals.createProposals(clients, "shopee", sid, name, a.changes.map((x: any) => ({ item_id: x.item_id, images: { mode: x.mode, urls: x.image_urls, ...(x.position !== undefined && { position: x.position }) }, note: x.note })));
        return ok({ created: r.created.length, skipped: r.skipped, proposals: r.created.map((p) => ({ id: p.id, brand: p.brand, product_id: p.product_id, mode: p.image_op?.mode })), next: "Minta pengguna membuka dashboard > Persetujuan untuk melihat gambar lama vs baru dan menyetujui." });
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );
  server.tool(
    "propose_cover",
    "Singkatan propose_images mode cover: ganti cover (gambar pertama) banyak produk Shopee dengan 1 gambar per produk; disetujui di dashboard.",
    { shop_id: z.union([z.number().int(), z.string()]).optional(), changes: z.array(z.object({ item_id: z.union([z.number().int(), z.string()]), image_url: z.string().url(), note: z.string().max(300).optional() })).min(1).max(40) },
    (async (a: any) => {
      try {
        const { sid, name, clients } = await shopeeShop(a.shop_id);
        const r = await proposals.createProposals(clients, "shopee", sid, name, a.changes.map((x: any) => ({ item_id: x.item_id, images: { mode: "cover", urls: [x.image_url] }, note: x.note })));
        return ok({ created: r.created.length, skipped: r.skipped, proposals: r.created.map((p) => ({ id: p.id, brand: p.brand, product_id: p.product_id })), next: "Minta pengguna membuka dashboard > Persetujuan untuk menyetujui." });
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );
  server.tool(
    "shopee_upload_image",
    "Unggah gambar dari URL HTTPS publik ke media space Shopee dan kembalikan image_id, untuk visual selain galeri produk: foto variasi (update_tier_variation), gambar deskripsi extended, logo/banner toko (shop/update_profile), kategori toko, dll. Pakai bersama shopee_api_call (POST tetap butuh user_confirmed). Syarat: JPG/PNG, 1:1, min 500 px (Panduan Shopee Mall), maks 10 MB. Butuh user_confirmed=true.",
    { shop_id: z.union([z.number().int(), z.string()]).optional(), image_urls: z.array(z.string().url()).min(1).max(9), user_confirmed: z.boolean().optional() },
    (async (a: any) => {
      try {
        if (a.user_confirmed !== true) return fail(new Error("Unggah ke akun Shopee butuh persetujuan pengguna di chat; ulangi dengan user_confirmed=true setelah disetujui."));
        const pa = await import("./productAdmin");
        const g = await import("./shopeeGateway");
        const sid = Number(await c().resolveShop(a.shop_id === undefined ? undefined : Number(a.shop_id)));
        const out: any[] = [];
        for (const url of a.image_urls) {
          try { out.push({ url, ...(await pa.uploadShopeeImage({ shopee: c() }, url)) }); } catch (e) { out.push({ url, error: e instanceof Error ? e.message : String(e) }); }
        }
        await g.audit({ path: "/api/v2/media_space/upload_image", shop_id: sid, kind: "write", body: { urls: a.image_urls }, ok: out.some((x) => x.image_id) });
        return ok({ shop_id: sid, uploaded: out });
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );
  server.tool(
    "propose_description_bulk",
    "Ajukan perubahan DESKRIPSI massal untuk banyak produk Shopee dengan satu operasi yang sama: append (tambah di akhir), prepend (tambah di awal), atau replace (ganti teks tertentu). Untuk deskripsi berbeda per produk pakai propose_changes. Tidak menulis ke Shopee; disetujui di dashboard (Persetujuan). Append/prepend dilewati bila teks sudah ada.",
    {
      shop_id: z.union([z.number().int(), z.string()]).optional(),
      item_ids: z.array(z.union([z.number().int(), z.string()])).min(1).max(40),
      mode: z.enum(["append", "prepend", "replace"]),
      text: z.string().max(3000).optional().describe("Teks untuk append/prepend"),
      find: z.string().max(500).optional().describe("Teks yang dicari (replace)"),
      replace_with: z.string().max(3000).optional(),
      note: z.string().max(300).optional(),
    },
    (async (a: any) => {
      try {
        if (a.mode !== "replace" && !a.text?.trim()) return fail(new Error("text wajib untuk append/prepend"));
        const { sid, name, clients } = await shopeeShop(a.shop_id);
        const r = await proposals.createDescriptionOps(clients, "shopee", sid, name, a.item_ids, { mode: a.mode, text: a.text, find: a.find, replace_with: a.replace_with }, a.note);
        return ok({ created: r.created.length, skipped: r.skipped, proposals: r.created.map((p) => ({ id: p.id, brand: p.brand, product_id: p.product_id, score_before: p.before.total, score_after: p.after.total })), next: "Minta pengguna membuka dashboard > Persetujuan untuk menyetujui." });
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );

  const anyClients = () => ({ shopee: c(), tiktok: tiktokConfigured(loadTikTokConfig()) ? t() : undefined });
  const anyShop = async (platform: "shopee" | "tiktok", shop_id: unknown) =>
    platform === "shopee" ? String(await c().resolveShop(shop_id === undefined || shop_id === "" ? undefined : Number(shop_id))) : await t().resolveShop(shop_id === undefined || shop_id === "" ? undefined : String(shop_id));

  server.tool(
    "decide_proposals",
    "Putuskan usulan perubahan (setara tombol di dashboard > Persetujuan): approve = terapkan ke marketplace (nama/deskripsi/cover, dengan backup), reject = tolak, revert = batalkan yang sudah diterapkan. HANYA panggil approve/revert setelah pengguna menyetujui di chat dengan menyebut ID usulan atau item (aturan baku: perubahan butuh persetujuan Aditya). Sebutkan ID eksplisit (maks 40), jangan menyetujui 'semua'. Isi user_confirmed=true hanya bila persetujuan itu memang diberikan.",
    { action: z.enum(["approve", "reject", "revert"]), ids: z.array(z.string()).min(1).max(40), user_confirmed: z.boolean().optional() },
    (async (a: any) => {
      try {
        if (a.action !== "reject" && a.user_confirmed !== true) return fail(new Error("Persetujuan pengguna di chat diperlukan: minta pengguna menyebut ID yang disetujui, lalu panggil lagi dengan user_confirmed=true."));
        if (a.action === "reject") return ok(await proposals.reject(a.ids));
        if (a.action === "approve") return ok(await proposals.approve(anyClients() as any, a.ids));
        return ok(await proposals.revert(anyClients() as any, a.ids));
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );
  server.tool(
    "dashboard_overview",
    "Ringkasan dashboard: semua toko Shopee dan TikTok Shop beserta masa berlaku izin akses, job aktif, produk menunggu/gagal.",
    {},
    (async () => {
      try { const { overview } = await import("./dashboard"); return ok(await overview(loadConfig())); } catch (e) { return fail(e); }
    }) as any,
  );
  server.tool(
    "list_vouchers",
    "Voucher Shopee yang sedang aktif/akan datang per toko (menu Voucher di dashboard). TikTok belum didukung.",
    { refresh: z.boolean().optional() },
    (async (a: any) => {
      try { const { activeVouchersCached } = await import("./vouchers"); return ok(await activeVouchersCached(loadConfig(), Boolean(a.refresh))); } catch (e) { return fail(e); }
    }) as any,
  );
  server.tool(
    "upcoming_promos",
    "Kalender promo mendatang (flash sale/diskon Shopee dan aktivitas TikTok Shop) per toko, seperti menu Kalender di dashboard.",
    { refresh: z.boolean().optional() },
    (async (a: any) => {
      try { const { upcomingPromosCached } = await import("./promos"); return ok(await upcomingPromosCached(loadConfig(), Boolean(a.refresh))); } catch (e) { return fail(e); }
    }) as any,
  );
  server.tool(
    "catalog_products",
    "Daftar produk seperti halaman Produk di dashboard: nama, status, harga asli/diskon, skor judul. platform shopee atau tiktok; cursor dari hasil sebelumnya untuk halaman berikut.",
    { platform: z.enum(["shopee", "tiktok"]), shop_id: z.union([z.number().int(), z.string()]).optional(), status: z.string().optional(), cursor: z.string().optional(), q: z.string().optional() },
    (async (a: any) => {
      try {
        const pa = await import("./productAdmin");
        const sid = await anyShop(a.platform, a.shop_id);
        return ok(await pa.listProducts(anyClients() as any, a.platform, sid, { status: a.status, cursor: a.cursor, q: a.q }));
      } catch (e) { return fail(e); }
    }) as any,
  );
  server.tool(
    "product_detail",
    "Detail satu produk (nama, deskripsi penuh, skor judul/deskripsi/gabungan, isu SEO) seperti jendela Detail di dashboard.",
    { platform: z.enum(["shopee", "tiktok"]), shop_id: z.union([z.number().int(), z.string()]).optional(), product_id: z.string() },
    (async (a: any) => {
      try {
        const pa = await import("./productAdmin");
        const sid = await anyShop(a.platform, a.shop_id);
        return ok(await pa.getDetail(anyClients() as any, a.platform, sid, a.product_id));
      } catch (e) { return fail(e); }
    }) as any,
  );
  server.tool(
    "ai_settings",
    "Lihat pengaturan AI (base URL, model, apakah kunci terisi; kunci tidak pernah ditampilkan) atau ganti model (set_model). Kunci API hanya diisi lewat dashboard > Pengaturan AI, bukan lewat chat.",
    { action: z.enum(["view", "set_model"]).default("view"), model: z.string().max(120).optional() },
    (async (a: any) => {
      try {
        const st = await import("./settings");
        const secret = loadConfig().mcpSecret;
        if (a.action === "set_model") {
          const m = String(a.model ?? "").trim();
          if (!m || !st.MODEL_RE.test(m)) return fail(new Error("Nama model tidak valid."));
          await st.saveLlmStored({ model: m }, secret);
        }
        const r = await resolveLlmConfig(secret);
        return ok({ base_url: r.baseUrl, model: r.model, has_key: Boolean(r.apiKey), source: r.source, ai_ready: llmReady(r) });
      } catch (e) { return fail(e); }
    }) as any,
  );

  server.tool(
    "shopee_api_catalog",
    "Cari endpoint Shopee Open Platform v2 yang umum dipakai (per modul: product, order, logistics, returns, payment, shop, discount, voucher, shop_flash_sale, bundle_deal, add_on_deal, ads, sellerchat, account_health, dst). Katalog tidak lengkap; endpoint lain di dokumentasi Shopee tetap bisa dipanggil lewat shopee_api_call asalkan izin app mencakupnya.",
    { query: z.string().optional(), module: z.string().optional() },
    (async (a: any) => ok((await import("./shopeeGateway")).searchCatalog(a.query, a.module))) as any,
  );
  server.tool(
    "shopee_api_call",
    "Panggil endpoint Shopee Open Platform v2 apa pun untuk toko terhubung (akses penuh sesuai izin app). GET = baca, langsung jalan. POST = tulis: WAJIB user_confirmed=true setelah pengguna menyetujui di chat dengan menyebut aksinya; aksi yang tidak bisa dibatalkan (delete, cancel, reject, ship, dispute, refund, end, unlist, dst) wajib juga irreversible_ok=true. Sebelum POST, jelaskan ke pengguna endpoint, toko, dan isi perubahan. Token tidak pernah ditampilkan; semua tulis dicatat (lihat shopee_api_log). Untuk unggah gambar pakai propose_cover. Untuk perubahan nama/deskripsi produk lebih baik lewat propose_changes agar ada skor dan persetujuan dashboard.",
    {
      shop_id: z.union([z.number().int(), z.string()]).optional(),
      method: z.enum(["GET", "POST"]),
      path: z.string().describe("contoh /api/v2/order/get_order_list"),
      params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("query string untuk GET (nilai array digabung koma)"),
      body: z.record(z.string(), z.any()).optional().describe("JSON untuk POST"),
      user_confirmed: z.boolean().optional(),
      irreversible_ok: z.boolean().optional(),
    },
    (async (a: any) => {
      const g = await import("./shopeeGateway");
      try {
        const bad = g.validatePath(a.path);
        if (bad) return fail(new Error(bad));
        const kind = g.classify(a.method, a.path);
        if (kind !== "read" && a.user_confirmed !== true) return fail(new Error(`Aksi tulis (${a.path}) butuh persetujuan pengguna di chat. Jelaskan aksinya, minta persetujuan, lalu ulangi dengan user_confirmed=true.`));
        if (kind === "destructive" && a.irreversible_ok !== true) return fail(new Error(`${a.path} kemungkinan tidak bisa dibatalkan. Konfirmasi ulang secara eksplisit dengan pengguna, lalu ulangi dengan irreversible_ok=true.`));
        const sid = Number(await c().resolveShop(a.shop_id === undefined ? undefined : Number(a.shop_id)));
        let res: any, error: string | undefined;
        try {
          res = a.method === "GET" ? await c().get(sid, a.path, a.params ?? {}) : await c().post(sid, a.path, a.body ?? {});
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
        if (kind !== "read") await g.audit({ path: a.path, shop_id: sid, kind, body: a.body, ok: !error, error });
        if (error) return fail(new Error(error));
        const t = g.trim(res);
        return ok({ shop_id: sid, path: a.path, kind, truncated: t.truncated, response: t.data });
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );
  server.tool(
    "shopee_api_log",
    "Riwayat panggilan tulis lewat shopee_api_call (endpoint, toko, isi, berhasil/gagal), terbaru dulu.",
    { limit: z.number().int().min(1).max(100).default(20) },
    (async (a: any) => {
      const { KEYS: K, getStore: gs } = await import("./store");
      const all = Object.values(await gs().hgetall<any>(K.shopeeApiLog)).sort((x: any, y: any) => String(y.at).localeCompare(String(x.at)));
      return ok(all.slice(0, a.limit));
    }) as any,
  );

  server.tool(
    "list_proposals",
    "Daftar usulan perubahan dan statusnya (pending, applied, rejected, failed, stale, reverted).",
    { status: z.enum(["pending", "applied", "rejected", "failed", "stale", "reverted", "all"]).default("pending"), platform: z.enum(["shopee", "tiktok"]).optional() },
    (async (a: any) => {
      try {
        const list = await proposals.listProposals({ status: a.status, platform: a.platform });
        return ok(list.slice(0, 100).map((p) => ({ id: p.id, platform: p.platform, brand: p.brand, product_id: p.product_id, status: p.status, name: p.new_name ?? p.current_name, score: `${p.before.total}→${p.after.total}`, error: p.error })));
      } catch (e) {
        return fail(e);
      }
    }) as any,
  );

  server.tool(
    "score_text",
    "Beri skor SEO (0-100, grade A-D) untuk judul dan/atau deskripsi menurut aturan baku sistem, tanpa memanggil marketplace. Pakai untuk mencoba beberapa kandidat judul sebelum propose_changes.",
    { platform: z.enum(["shopee", "tiktok"]), title: z.string().optional(), description: z.string().optional() },
    (async (a: any) => {
      const lim = a.platform === "shopee" ? seo.SHOPEE_LIMITS : seo.TIKTOK_LIMITS;
      return ok({ title: a.title === undefined ? undefined : scoreTitle(a.title, lim), description: a.description === undefined ? undefined : scoreDescription(a.description, lim) });
    }) as any,
  );

  server.tool(
    "ai_score_listing",
    "Skor listing (judul + deskripsi) satu produk memakai AI Kenari dengan rubrik baku Delova (format judul baku, klaim terlarang, aturan kain, karakter brand). Hasil: skor per parameter, masalah, dan usulan judul. Untuk menerapkan usulan, lanjutkan dengan propose_changes.",
    { platform: z.enum(["shopee", "tiktok"]), shop_id: z.string(), product_id: z.string(), fresh: z.boolean().optional() },
    (async (a: any) => {
      const { makeClients, aiScoreProduct } = await import("./productAdmin");
      return ok(await aiScoreProduct(makeClients(loadConfig()), a.platform, a.shop_id, a.product_id, a.fresh));
    }) as any,
  );
  server.tool(
    "rubrik_skor",
    "Tampilkan rubrik skor listing yang sedang dipakai sistem (versi, tanggal acuan dokumen baku, parameter dan bobot). Bandingkan tanggal ini dengan revisi terakhir dokumen 'Aturan Kerja Tim AI Delova (Baku)'; bila dokumen lebih baru, rubrik harus diperbarui (src/lib/rubric.ts).",
    {},
    (async () => {
      const r = await import("./rubric");
      return ok({ version: r.rubricVersion(), acuan_dokumen: r.RUBRIC_DATE, dokumen: `https://docs.google.com/document/d/${r.BAKU_DOC_ID}/edit`, parameter: r.PARAMS });
    }) as any,
  );
}
