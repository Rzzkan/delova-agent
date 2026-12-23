/**
 * Database penjualan & traffic per toko (Redis). Data ditarik dari Shopee SEKALI lalu diperbarui bertahap:
 *  - Pesanan : sinkron pertama 30 hari (create_time); berikutnya hanya yang BERUBAH sejak sinkron terakhir (update_time),
 *              jadi pembatalan/penyelesaian pesanan lama ikut diperbarui. Upsert per order_sn.
 *  - Retur   : ulang 7 hari terakhir tiap sinkron (status retur bisa berubah). Upsert per return_sn.
 *  - Iklan   : ulang 3 hari terakhir (angka hari terbaru masih bergerak). Upsert per tanggal.
 *  - Traffic : snapshot views/terjual seumur produk tiap 6 jam; satu snapshot per hari disimpan, sehingga traffic
 *              PER PERIODE bisa dihitung (selisih snapshot) setelah data terkumpul.
 * Laporan dihitung dari database ini, bukan dari panggilan Shopee, jadi cepat. Kursor maju hanya bila bagian itu sukses.
 */
import { AdDay, ItemStat, OrderRec, ReturnRec, dayOf, fetchAds, fetchItemStats, fetchOrders, fetchReturns } from "./analytics";
import type { ShopeeClient } from "./shopee";
import { KEYS, getStore } from "./store";

export const BACKFILL_DAYS = 30;
export const RETAIN_DAYS = 95;
export const FRESH_MS = 30 * 60 * 1000;
const ITEMS_EVERY = 6 * 3600;
const RETURN_OVERLAP = 7 * 86400;
// pesanan batal bisa mengubah GMV iklan beberapa hari ke belakang
const ADS_OVERLAP = 8 * 86400;
// naikkan bila bentuk data iklan berubah: data lama ditarik ulang sekali
const ADS_VERSION = 2;
const ORDER_OVERLAP = 10 * 60;

export interface SyncState {
  orders_to?: number; returns_to?: number; ads_to?: number; ads_v?: number; items_at?: number;
  synced_at?: number; first_sync_at?: number; warnings?: string[]; truncated?: boolean;
  counts?: { orders: number; returns: number; ads: number; items: number };
}
type SnapItem = [number, number, number]; // item_id, views, sold
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const isoAds = (d: string) => { const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(d); return m ? `${m[3]}-${m[2]}-${m[1]}` : d; };

export const getState = async (shop: number): Promise<SyncState> => (await getStore().hget<SyncState>(KEYS.salesSync, String(shop))) ?? {};
const putState = (shop: number, s: SyncState) => getStore().hset(KEYS.salesSync, String(shop), s);

/** Sinkron bertahap satu toko. `full` = tarik ulang 30 hari penuh. Aman dijalankan berulang. */
export async function syncShop(c: ShopeeClient, shopId: number, o: { now?: number; full?: boolean } = {}): Promise<SyncState> {
  const store = getStore();
  const lock = `sales:sync:${shopId}`;
  if (!(await store.lock(lock, 150))) return getState(shopId); // sinkron lain sedang berjalan
  try {
    const now = Math.floor((o.now ?? Date.now()) / 1000);
    const st = await getState(shopId);
    if (o.full) { delete st.orders_to; delete st.returns_to; delete st.ads_to; }
    const warnings: string[] = [];
    const backfill = now - BACKFILL_DAYS * 86400;
    const counts = st.counts ?? { orders: 0, returns: 0, ads: 0, items: 0 };

    // pesanan
    try {
      const incremental = st.orders_to !== undefined && now - st.orders_to < BACKFILL_DAYS * 86400;
      const from = incremental ? st.orders_to! - ORDER_OVERLAP : backfill;
      const r = await fetchOrders(c, shopId, from, now, incremental ? "update_time" : "create_time");
      await store.hsetMany(KEYS.salesOrders(shopId), Object.fromEntries(r.orders.map((x) => [x.sn, x])));
      st.orders_to = now;
      st.truncated = r.truncated || undefined;
      if (r.truncated) warnings.push("Pesanan: terlalu banyak untuk satu sinkron; sisanya akan menyusul pada sinkron berikutnya.");
    } catch (e) { warnings.push(`Pesanan: ${errText(e)}`); }

    // retur
    try {
      const from = st.returns_to !== undefined ? Math.max(backfill, st.returns_to - RETURN_OVERLAP) : backfill;
      const r = await fetchReturns(c, shopId, from, now);
      await store.hsetMany(KEYS.salesReturns(shopId), Object.fromEntries(r.map((x) => [x.sn, x])));
      st.returns_to = now;
    } catch (e) { warnings.push(`Retur: ${errText(e)}`); }

    // iklan
    try {
      const from = st.ads_to !== undefined && st.ads_v === ADS_VERSION ? Math.max(backfill, st.ads_to - ADS_OVERLAP) : backfill;
      const r = await fetchAds(c, shopId, from, now);
      await store.hsetMany(KEYS.salesAds(shopId), Object.fromEntries(r.map((x) => { const d = isoAds(x.date); return [d, { ...x, date: d }]; })));
      st.ads_to = now;
      st.ads_v = ADS_VERSION;
    } catch (e) { warnings.push(`Iklan: ${errText(e)}`); }

    // traffic produk (snapshot)
    if (o.full || st.items_at === undefined || now - st.items_at >= ITEMS_EVERY) {
      try {
        const stats = await fetchItemStats(c, shopId);
        const snap: SnapItem[] = stats.map((x) => [x.item_id, x.views, x.sold_lifetime]);
        await store.hsetMany(KEYS.salesItems(shopId), { latest: { t: now, stats }, [`snap:${dayOf(now)}`]: snap });
        st.items_at = now;
        counts.items = stats.length;
      } catch (e) { warnings.push(`Traffic produk: ${errText(e)}`); }
    }

    // pembersihan data lama
    if (store.hdel) {
      const cutDay = dayOf(now - RETAIN_DAYS * 86400);
      const old = Object.entries(await store.hgetall<OrderRec>(KEYS.salesOrders(shopId))).filter(([, v]) => v.day < cutDay).map(([k]) => k);
      await store.hdel(KEYS.salesOrders(shopId), old);
      const oldR = Object.entries(await store.hgetall<ReturnRec>(KEYS.salesReturns(shopId))).filter(([, v]) => v.day < cutDay).map(([k]) => k);
      await store.hdel(KEYS.salesReturns(shopId), oldR);
      const items = await store.hgetall<unknown>(KEYS.salesItems(shopId));
      await store.hdel(KEYS.salesItems(shopId), Object.keys(items).filter((k) => k.startsWith("snap:") && k.slice(5) < cutDay));
    }

    counts.orders = Object.keys(await store.hgetall(KEYS.salesOrders(shopId))).length;
    counts.returns = Object.keys(await store.hgetall(KEYS.salesReturns(shopId))).length;
    counts.ads = Object.keys(await store.hgetall(KEYS.salesAds(shopId))).length;
    const next: SyncState = { ...st, warnings, counts, synced_at: now, first_sync_at: st.first_sync_at ?? now };
    await putState(shopId, next);
    return next;
  } finally {
    await store.unlock(lock);
  }
}

export interface Window {
  orders: OrderRec[]; returns: ReturnRec[]; ads: AdDay[]; stats: ItemStat[];
  baseline: Map<number, { views: number; sold: number }> | null; baselineDay: string | null; state: SyncState;
}

/** Baca data periode dari database (tanpa memanggil Shopee). */
export async function readWindow(shopId: number, from: number, to: number): Promise<Window> {
  const store = getStore();
  const fromDay = dayOf(from), toDay = dayOf(to);
  const [orders, returns, ads, items, state] = await Promise.all([
    store.hgetall<OrderRec>(KEYS.salesOrders(shopId)), store.hgetall<ReturnRec>(KEYS.salesReturns(shopId)),
    store.hgetall<AdDay>(KEYS.salesAds(shopId)), store.hgetall<any>(KEYS.salesItems(shopId)), getState(shopId),
  ]);
  const inRange = (d: string) => d >= fromDay && d <= toDay;
  // baseline: snapshot terdekat pada/ sebelum awal periode (maks 2 hari sebelum), untuk traffic per periode
  const snapDays = Object.keys(items).filter((k) => k.startsWith("snap:")).map((k) => k.slice(5)).sort();
  const baseDay = [...snapDays].reverse().find((d) => d <= fromDay && d >= dayOf(from - 2 * 86400)) ?? null;
  const baseline = baseDay ? new Map((items[`snap:${baseDay}`] as SnapItem[]).map(([id, views, sold]) => [id, { views, sold }])) : null;
  return {
    orders: Object.values(orders).filter((x) => inRange(x.day)),
    returns: Object.values(returns).filter((x) => inRange(x.day)),
    ads: Object.values(ads).filter((x) => inRange(x.date)),
    stats: (items.latest?.stats as ItemStat[]) ?? [],
    baseline, baselineDay: baseDay, state,
  };
}

/** Sinkron semua toko secara berurutan (dipakai penjadwal). Berhenti bila melewati anggaran waktu. */
export async function syncAll(c: ShopeeClient, budgetMs = 45_000, now = Date.now()) {
  const t0 = Date.now();
  const done: number[] = [];
  let remaining = 0;
  for (const s of await c.shops()) {
    const st = await getState(s.shop_id);
    if (st.synced_at && now / 1000 - st.synced_at < FRESH_MS / 1000 && st.orders_to !== undefined) continue;
    if (Date.now() - t0 > budgetMs) { remaining++; continue; }
    try { await syncShop(c, s.shop_id, { now }); done.push(s.shop_id); } catch (e) { console.error(`sinkron toko ${s.shop_id} gagal:`, errText(e)); }
  }
  return { done, remaining };
}
