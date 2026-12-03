import { beforeEach, describe, expect, it } from "vitest";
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
function tools() {
  const m = new Map<string, (a: any) => Promise<any>>();
  registerTools({ tool: (n: string, _d: string, _s: unknown, h: any) => m.set(n, h) } as any, () => ({}) as any, () => ({}) as any);
  return m;
}
beforeEach(() => setStoreForTests(new MemStore()));

describe("tool MCP setara dashboard", () => {
  it("semua fitur dashboard punya tool", () => {
    const names = [...tools().keys()];
    for (const n of ["decide_proposals", "dashboard_overview", "list_vouchers", "upcoming_promos", "catalog_products", "product_detail", "ai_settings", "propose_cover", "propose_description_bulk", "ai_score_listing", "sales_traffic_report", "list_proposals"]) expect(names).toContain(n);
  });
  it("approve/revert tanpa user_confirmed ditolak, reject boleh", async () => {
    const t = tools().get("decide_proposals")!;
    for (const action of ["approve", "revert"]) {
      const r = await t({ action, ids: ["x"] });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/Persetujuan pengguna/);
    }
    const r = await t({ action: "reject", ids: ["x"] });
    expect(r.isError).toBeUndefined();
  });
});
