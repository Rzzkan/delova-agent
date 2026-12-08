import { beforeEach, describe, expect, it } from "vitest";
import * as a from "../src/lib/analytics";
import * as db from "../src/lib/salesDb";
import { KEYS, Store, setStoreForTests } from "../src/lib/store";

class MemStore implements Store {
  d: Record<string, Record<string, any>> = {};
  async hget<T>(h: string, f: string) { const v = this.d[h]?.[f]; return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as T); }
  async hset(h: string, f: string, v: unknown) { (this.d[h] ??= {})[f] = JSON.parse(JSON.stringify(v)); }
  async hsetMany(h: string, e: Record<string, unknown>) { for (const [k, v] of Object.entries(e)) await this.hset(h, k, v); }
  async hgetall<T>(h: string) { return JSON.parse(JSON.stringify(this.d[h] ?? {})) as Record<string, T>; }
  async hdel(h: string, f: string[]) { for (const k of f) delete this.d[h]?.[k]; }
  async lock() { return true; }
  async unlock() {}
}
let store: MemStore;
beforeEach(() => { store = new MemStore(); setStoreForTests(store); });

const NOW = 1_793_400_000_000; // ms
const T = NOW / 1000;

function client(state: { status: string; views: number; sold: number }) {
  const calls: { path: string; p: any }[] = [];
  const c: any = {
    calls,
    async shops() { return [{ shop_id: 5, shop_name: "Delova Kids" }]; },
    async get(_s: number, path: string, p: any) {
      calls.push({ path, p });
      if (path.endsWith("get_order_list")) return { response: { order_list: [{ order_sn: "A1" }], more: false } };
      if (path.endsWith("get_order_detail")) return { response: { order_list: [{ order_sn: "A1", create_time: T - 86400, order_status: state.status, item_list: [{ item_id: 1, item_name: "Kebaya", model_quantity_purchased: 2, model_discounted_price: 100000 }] }] } };
      if (path.endsWith("get_return_list")) return { response: { return: [], more: false } };
      if (path.endsWith("get_all_cpc_ads_daily_performance")) return { response: [{ date: "30-10-2026", expense: 1000, broad_order_amount: 8000 }] };
      if (path.endsWith("get_item_list")) return { response: { item: [{ item_id: 1 }], has_next_page: false } };
      if (path.endsWith("get_item_base_info")) return { response: { item_list: [{ item_id: 1, item_name: "Kebaya" }] } };
      if (path.endsWith("get_item_extra_info")) return { response: { item_list: [{ item_id: 1, views: state.views, sale: state.sold, likes: 0, rating_star: 4.9, comment_count: 0 }] } };
      throw new Error("unexpected " + path);
    },
  };
  return c;
}

describe("database penjualan", () => {
  it("sinkron pertama = 30 hari create_time; berikutnya hanya yang berubah (update_time) dan status diperbarui", async () => {
    const st = { status: "READY_TO_SHIP", views: 300, sold: 3 };
    const c = client(st);
    await db.syncShop(c, 5, { now: NOW });
    const first = c.calls.find((x: any) => x.path.endsWith("get_order_list"))!.p;
    expect(first.time_range_field).toBe("create_time");
    expect(NOW / 1000 - first.time_from).toBeGreaterThan(29 * 86400);

    st.status = "CANCELLED"; // pesanan lama dibatalkan
    c.calls.length = 0;
    await db.syncShop(c, 5, { now: NOW + 3600_000 });
    const second = c.calls.find((x: any) => x.path.endsWith("get_order_list"))!.p;
    expect(second.time_range_field).toBe("update_time");
    expect(second.time_from).toBeGreaterThan(NOW / 1000 - 1000); // hanya sejak sinkron terakhir, bukan 30 hari
    const saved = await store.hget<a.OrderRec>(KEYS.salesOrders(5), "A1");
    expect(saved!.status).toBe("CANCELLED");
    expect(Object.keys(store.d[KEYS.salesOrders(5)])).toHaveLength(1); // upsert, tidak dobel
  });

  it("laporan membaca database: kedua kali tanpa panggilan Shopee; force memicu sinkron", async () => {
    const c = client({ status: "COMPLETED", views: 300, sold: 3 });
    const r1 = await a.buildReport(c, 5, 7, { now: NOW });
    expect(r1.summary.revenue).toBe(200000);
    expect(r1.synced_at).not.toBeNull();
    const n = c.calls.length;
    const r2 = await a.buildReport(c, 5, 7, { now: NOW + 5 * 60_000 });
    expect(c.calls.length).toBe(n);
    expect(r2.data_age_minutes).toBe(5);
    await a.buildReport(c, 5, 7, { now: NOW + 6 * 60_000, force: true });
    expect(c.calls.length).toBeGreaterThan(n);
  });

  it("data lebih dari 30 menit dianggap basi dan disinkron ulang", async () => {
    const c = client({ status: "COMPLETED", views: 300, sold: 3 });
    await a.buildReport(c, 5, 7, { now: NOW });
    const n = c.calls.length;
    await a.buildReport(c, 5, 7, { now: NOW + 31 * 60_000 });
    expect(c.calls.length).toBeGreaterThan(n);
  });

  it("bagian yang gagal tidak memajukan kursornya dan dilaporkan", async () => {
    const c = client({ status: "COMPLETED", views: 300, sold: 3 });
    const orig = c.get.bind(c);
    c.get = async (s: number, path: string, p: any) => { if (path.endsWith("get_return_list")) throw new Error("error_permission"); return orig(s, path, p); };
    const st = await db.syncShop(c, 5, { now: NOW });
    expect(st.warnings!.join()).toMatch(/Retur: error_permission/);
    expect(st.returns_to).toBeUndefined();
    expect(st.orders_to).toBeDefined();
  });

  it("traffic per periode memakai selisih snapshot bila tersedia", async () => {
    const stats = [{ item_id: 1, name: "A", views: 1000, sold_lifetime: 50, likes: 0, rating: null, comments: 0 }];
    const base = new Map([[1, { views: 900, sold: 49 }]]);
    expect(a.trafficBasis(stats, base)).toBe("periode");
    const rows = a.buildProducts([], [], stats, base);
    expect(rows[0].views).toBe(100);
    expect(rows[0].sold_lifetime).toBe(1);
    expect(a.trafficBasis(stats, null)).toBe("seumur produk");
    expect(a.buildProducts([], [], stats, null)[0].views).toBe(1000);
  });

  it("pembersihan data lebih dari 95 hari", async () => {
    await store.hset(KEYS.salesOrders(5), "OLD", { sn: "OLD", day: "2026-01-01", status: "COMPLETED", total: 0, lines: [] });
    await db.syncShop(client({ status: "COMPLETED", views: 1, sold: 1 }), 5, { now: NOW });
    expect(store.d[KEYS.salesOrders(5)]["OLD"]).toBeUndefined();
  });
});
