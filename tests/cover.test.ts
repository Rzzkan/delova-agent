import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/imageFetch", async (orig) => {
  const real = await orig<typeof import("../src/lib/imageFetch")>();
  return { ...real, fetchImage: vi.fn(async () => png(800, 800)) };
});
import * as pr from "../src/lib/proposals";
import { checkCover, dimensions } from "../src/lib/imageFetch";
import { Store, setStoreForTests } from "../src/lib/store";

function png(w: number, h: number) {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w); dv.setUint32(20, h);
  return b;
}
class MemStore implements Store {
  d: Record<string, Record<string, any>> = {};
  async hget<T>(h: string, f: string) { const v = this.d[h]?.[f]; return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as T); }
  async hset(h: string, f: string, v: unknown) { (this.d[h] ??= {})[f] = JSON.parse(JSON.stringify(v)); }
  async hsetMany(h: string, e: Record<string, unknown>) { for (const [k, v] of Object.entries(e)) await this.hset(h, k, v); }
  async hgetall<T>(h: string) { return JSON.parse(JSON.stringify(this.d[h] ?? {})) as Record<string, T>; }
  async lock() { return true; }
  async unlock() {}
}
beforeEach(() => setStoreForTests(new MemStore()));

describe("validasi cover", () => {
  it("PNG persegi lolos; tidak persegi/kecil/format lain ditolak", () => {
    expect(dimensions(png(800, 800))).toEqual({ type: "png", w: 800, h: 800 });
    expect(checkCover(png(800, 800)).mime).toBe("image/png");
    expect(() => checkCover(png(800, 600))).toThrow(/persegi/);
    expect(() => checkCover(png(200, 200))).toThrow(/minimal/);
    expect(() => checkCover(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(/JPG atau PNG/);
  });
});

describe("deskripsi massal", () => {
  it("append/prepend/replace dan tidak menggandakan", () => {
    expect(pr.applyDescOp("isi", { mode: "append", text: "Catatan" })).toBe("isi\n\nCatatan");
    expect(pr.applyDescOp("isi\n\nCatatan", { mode: "append", text: "Catatan" })).toBe("isi\n\nCatatan");
    expect(pr.applyDescOp("isi", { mode: "prepend", text: "Awal" })).toBe("Awal\n\nisi");
    expect(pr.applyDescOp("a b a", { mode: "replace", find: "a", replace_with: "x" })).toBe("x b x");
    expect(() => pr.applyDescOp("abc", { mode: "replace", find: "zzz" })).toThrow();
  });
});

describe("usulan cover", () => {
  function fake() {
    const state = { ids: ["a1", "a2", "a3"], posts: [] as any[], up: 0 };
    const c: any = {
      state,
      async get() { return { response: { item_list: [{ item_id: 1, item_name: "Kebaya Brokat Modern Wanita Set Rok Batik Lilit Baju Pesta", item_status: "NORMAL", description_type: "normal", description: "d".repeat(400), image: { image_id_list: state.ids, image_url_list: state.ids.map((i) => `https://img/${i}.jpg`) } }] } }; },
      async post(_s: number, path: string, b: any) { state.posts.push({ path, b }); if (b.image) state.ids = b.image.image_id_list; return { response: {} }; },
      async uploadImage() { state.up++; return "NEW"; },
    };
    return c;
  }
  it("usulan tidak menulis; setuju mengganti cover pertama saja; batal mengembalikan", async () => {
    const c = fake();
    const { created, skipped } = await pr.createProposals({ shopee: c } as any, "shopee", "9", "Delova Wardrobe", [{ item_id: 1, images: { mode: "cover", urls: ["https://x/cover.png"] } }]);
    expect(skipped).toEqual([]);
    expect(created).toHaveLength(1);
    expect(c.state.posts).toHaveLength(0);
    expect(c.state.up).toBe(0);
    const id = created[0].id;
    const r = await pr.approve({ shopee: c } as any, [id]);
    expect(r.applied).toBe(1);
    expect(c.state.up).toBe(1);
    expect(c.state.ids).toEqual(["NEW", "a2", "a3"]);
    const v = await pr.revert({ shopee: c } as any, [id]);
    expect(v.reverted).toBe(1);
    expect(c.state.ids).toEqual(["a1", "a2", "a3"]);
  });
  it("gambar berubah sejak usulan -> gagal tanpa menulis", async () => {
    const c = fake();
    const { created } = await pr.createProposals({ shopee: c } as any, "shopee", "9", null, [{ item_id: 1, images: { mode: "cover", urls: ["https://x/c.png"] } }]);
    c.state.ids = ["z1", "a2"];
    const r = await pr.approve({ shopee: c } as any, [created[0].id]);
    expect(r.applied).toBe(0);
    expect(c.state.up).toBe(0);
    expect(c.state.posts).toHaveLength(0);
  });
  it("mode append/insert/replace_all dan batas 9", async () => {
    const pa = await import("../src/lib/productAdmin");
    expect(pa.composeImages(["a", "b"], { mode: "append", urls: [] }, ["n"])).toEqual(["a", "b", "n"]);
    expect(pa.composeImages(["a", "b", "c"], { mode: "insert", urls: [], position: 1 }, ["n"])).toEqual(["a", "n", "b", "c"]);
    expect(pa.composeImages(["a", "b"], { mode: "replace_all", urls: [] }, ["x", "y", "z"])).toEqual(["x", "y", "z"]);
    expect(pa.composeImages(["a", "b"], { mode: "cover", urls: [] }, ["n"])).toEqual(["n", "b"]);
    expect(() => pa.checkImageOp({ mode: "append", urls: ["u", "v"] }, 8)).toThrow(/melebihi/);
    expect(() => pa.checkImageOp({ mode: "cover", urls: ["u", "v"] }, 3)).toThrow(/tepat 1/);
  });
  it("tambah foto: gambar lama tetap, baru di akhir, batal mengembalikan", async () => {
    const c = fake();
    const { created } = await pr.createProposals({ shopee: c } as any, "shopee", "9", "Delova Kids", [{ item_id: 1, images: { mode: "append", urls: ["https://x/1.png", "https://x/2.png"] } }]);
    expect(created).toHaveLength(1);
    await pr.approve({ shopee: c } as any, [created[0].id]);
    expect(c.state.ids).toEqual(["a1", "a2", "a3", "NEW", "NEW"]);
    await pr.revert({ shopee: c } as any, [created[0].id]);
    expect(c.state.ids).toEqual(["a1", "a2", "a3"]);
  });
  it("TikTok ditolak untuk cover", async () => {
    const r = await pr.createProposals({} as any, "tiktok", "1", null, [{ item_id: 1, images: { mode: "cover", urls: ["https://x/c.png"] } }]);
    expect(r.skipped[0].reason).toMatch(/Shopee saja/);
  });
});
