import { beforeEach, describe, expect, it } from "vitest";
import { ShopeeClient } from "../src/lib/shopee";
import { KEYS, Store, setStoreForTests } from "../src/lib/store";

class MemStore implements Store {
  d: Record<string, Record<string, any>> = {};
  async hget<T>(h: string, f: string) { const v = this.d[h]?.[f]; return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as T); }
  async hset(h: string, f: string, v: unknown) { (this.d[h] ??= {})[f] = JSON.parse(JSON.stringify(v)); }
  async hsetMany(h: string, e: Record<string, unknown>) { for (const [k, v] of Object.entries(e)) await this.hset(h, k, v); }
  async hgetall<T>(h: string) { return JSON.parse(JSON.stringify(this.d[h] ?? {})) as Record<string, T>; }
  async lock() { return true; }
  async unlock() {}
}

describe("keepAlive token Shopee", () => {
  it("perbarui yang hampir habis, laporkan yang sudah kedaluwarsa, lewati yang masih lama", async () => {
    const st = new MemStore();
    setStoreForTests(st);
    const now = Math.floor(Date.now() / 1000);
    const rec = (id: number, left: number) => ({ shop_id: id, access_token: "a", refresh_token: "r", expire_at: now + 100, refresh_expire_at: now + left * 86400 });
    await st.hset(KEYS.tokens, "1", rec(1, 5));   // hampir habis
    await st.hset(KEYS.tokens, "2", rec(2, 28));  // masih lama
    await st.hset(KEYS.tokens, "3", rec(3, -2));  // sudah kedaluwarsa
    const c: any = new ShopeeClient({ partnerId: 1, partnerKey: "k", host: "https://x", env: "test", readOnly: false } as any);
    const calls: number[] = [];
    c.refresh = async (id: number) => { calls.push(id); if (id === 4) throw new Error("boom"); };
    const r = await c.keepAlive();
    expect(calls).toEqual([1]);
    expect(r).toEqual({ refreshed: [1], expired: [3], failed: [] });
  });
});
