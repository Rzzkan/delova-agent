import { beforeEach, describe, expect, it } from "vitest";
import { CATALOG, classify, searchCatalog, trim, validatePath } from "../src/lib/shopeeGateway";
import { registerTools } from "../src/lib/tools";
import { Store, setStoreForTests } from "../src/lib/store";

class MemStore implements Store {
  d: Record<string, Record<string, any>> = {};
  async hget<T>(h: string, f: string) { const v = this.d[h]?.[f]; return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as T); }
  async hset(h: string, f: string, v: unknown) { (this.d[h] ??= {})[f] = JSON.parse(JSON.stringify(v)); }
  async hsetMany(h: string, e: Record<string, unknown>) { for (const [k, v] of Object.entries(e)) await this.hset(h, k, v); }
  async hgetall<T>(h: string) { return JSON.parse(JSON.stringify(this.d[h] ?? {})) as Record<string, T>; }
  async lock() { return true; }
  async unlock() {}
}
let store: MemStore;
beforeEach(() => { store = new MemStore(); setStoreForTests(store); });

describe("gateway Shopee", () => {
  it("validasi path", () => {
    expect(validatePath("/api/v2/order/get_order_list")).toBeNull();
    expect(validatePath("/api/v2/auth/token/get")).not.toBeNull();
    expect(validatePath("/api/v2/public/get_shops_by_partner")).not.toBeNull();
    expect(validatePath("https://evil.com/api/v2/order/x")).not.toBeNull();
    expect(validatePath("/api/v2/order/../x")).not.toBeNull();
    expect(validatePath("/api/v2/media_space/upload_image")).not.toBeNull();
  });
  it("klasifikasi", () => {
    expect(classify("GET", "/api/v2/order/get_order_list")).toBe("read");
    expect(classify("POST", "/api/v2/product/update_price")).toBe("write");
    expect(classify("POST", "/api/v2/product/delete_item")).toBe("destructive");
    expect(classify("POST", "/api/v2/logistics/ship_order")).toBe("destructive");
    expect(classify("POST", "/api/v2/order/cancel_order")).toBe("destructive");
    expect(classify("POST", "/api/v2/discount/end_discount")).toBe("destructive");
  });
  it("katalog valid semua dan bisa dicari", () => {
    for (const list of Object.values(CATALOG)) for (const x of list) expect(validatePath(x.path)).toBeNull();
    expect(searchCatalog("retur").endpoints.length).toBeGreaterThan(0);
    expect(searchCatalog(undefined, "order").endpoints.every((x) => x.path.includes("/order/"))).toBe(true);
  });
  it("respons besar dipotong", () => {
    expect(trim({ a: "x".repeat(100_000) }).truncated).toBe(true);
    expect(trim({ a: 1 }).truncated).toBe(false);
  });

  function tools(client: any) {
    const m = new Map<string, (a: any) => Promise<any>>();
    registerTools({ tool: (n: string, _d: string, _s: unknown, h: any) => m.set(n, h) } as any, () => client, () => ({}) as any);
    return m;
  }
  const client = () => {
    const calls: any[] = [];
    return { calls, resolveShop: async () => 7, get: async (s: number, p: string, q: any) => { calls.push(["GET", s, p, q]); return { response: { ok: 1 } }; }, post: async (s: number, p: string, b: any) => { calls.push(["POST", s, p, b]); return { response: {} }; } } as any;
  };
  it("GET langsung jalan; POST butuh konfirmasi; destruktif butuh konfirmasi kedua; tulis dicatat", async () => {
    const c = client();
    const t = tools(c).get("shopee_api_call")!;
    const r1 = await t({ method: "GET", path: "/api/v2/order/get_order_list", params: { page_size: 10 } });
    expect(r1.isError).toBeUndefined();
    expect(c.calls[0]).toEqual(["GET", 7, "/api/v2/order/get_order_list", { page_size: 10 }]);

    const r2 = await t({ method: "POST", path: "/api/v2/product/update_price", body: { item_id: 1 } });
    expect(r2.isError).toBe(true);
    expect(c.calls).toHaveLength(1);

    const r3 = await t({ method: "POST", path: "/api/v2/product/delete_item", body: { item_id: 1 }, user_confirmed: true });
    expect(r3.isError).toBe(true);
    expect(c.calls).toHaveLength(1);

    const r4 = await t({ method: "POST", path: "/api/v2/product/update_price", body: { item_id: 1 }, user_confirmed: true });
    expect(r4.isError).toBeUndefined();
    expect(c.calls).toHaveLength(2);
    expect(Object.keys(store.d["market:shopeeapilog"] ?? {})).toHaveLength(1);

    const r5 = await t({ method: "GET", path: "/api/v2/auth/token/get" });
    expect(r5.isError).toBe(true);
  });
});
