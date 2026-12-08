import { after } from "next/server";
import { isAuthorized } from "@/lib/auth";
import { loadConfig, loadTikTokConfig, tiktokConfigured } from "@/lib/config";
import { kickWorker, runSlice } from "@/lib/queue";
import { ShopeeClient } from "@/lib/shopee";
import { getStore } from "@/lib/store";
import { TikTokClient } from "@/lib/tiktok";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Worker antrian. Membalas 202 segera, lalu bekerja di belakang (after) selama ~38 dtk,
 * dan memicu dirinya sendiri lagi bila antrian belum habis.
 * Pemanggil: dirinya sendiri (POST + Bearer), penjadwal internal (Bearer MCP_SECRET).
 */
async function run(req: Request): Promise<Response> {
  const cfg = loadConfig();
  if (!isAuthorized(req, cfg.mcpSecret)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  after(async () => {
    try {
      // jaga token Shopee: maks sekali per 6 jam (kunci kedaluwarsa sendiri)
      const store = getStore();
      if (await store.lock("shopee:keepalive", 6 * 3600)) {
        const k = await new ShopeeClient(cfg).keepAlive();
        if (k.refreshed.length || k.expired.length || k.failed.length) console.log("keepalive token Shopee:", JSON.stringify(k));
      }
    } catch (e) {
      console.error("keepalive token gagal:", e);
    }
    try {
      // database penjualan: sinkron bertahap semua toko, maks sekali per 25 menit
      if (await getStore().lock("sales:syncall", 25 * 60)) {
        const { syncAll } = await import("@/lib/salesDb");
        const { done, remaining } = await syncAll(new ShopeeClient(cfg), 40_000);
        if (done.length) console.log("sinkron penjualan toko:", done.join(","));
        if (remaining > 0) await getStore().unlock("sales:syncall"); // masih ada toko: lanjutkan di tick berikutnya
      }
    } catch (e) {
      console.error("sinkron penjualan gagal:", e);
    }
    try {
      const ttCfg = loadTikTokConfig();
      const r = await runSlice(new ShopeeClient(cfg), undefined, tiktokConfigured(ttCfg) ? new TikTokClient(cfg, ttCfg) : undefined);
      if (r.more) await kickWorker(cfg);
    } catch (e) {
      console.error("worker slice gagal:", e);
    }
  });
  return Response.json({ accepted: true }, { status: 202 });
}

export { run as GET, run as POST };
