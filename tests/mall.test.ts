import { describe, expect, it } from "vitest";
import { MALL_RULES, auditProductMall, checkShopDescription, checkShopName, checkSkuCount, checkUsername, duplicateNames } from "../src/lib/mall";
import { mallDescriptionIssues, mallTitleIssues, checkTitle, checkDescription } from "../src/lib/rubric";
import { SHOPEE_LIMITS } from "../src/lib/seo";

describe("judul menurut Panduan Mall", () => {
  it("menerima judul 4-10 kata Title Case", () => {
    expect(mallTitleIssues("Delova Wardrobe - Kebaya Brokat Modern Putih", "wardrobe")).toEqual([]);
  });
  it("menolak <4 kata, >10 kata, huruf kecil, full kapital, dan kata spam", () => {
    expect(mallTitleIssues("Kebaya Putih", "wardrobe")[0]).toMatch(/2 kata/);
    expect(mallTitleIssues("Delova Wardrobe Kebaya Brokat Modern Putih Elegan Resmi Pesta Lamaran Wisuda", "wardrobe")[0]).toMatch(/spam/);
    expect(mallTitleIssues("Delova Wardrobe Kebaya brokat Putih", "wardrobe").join()).toMatch(/Title Case/);
    expect(mallTitleIssues("Delova Wardrobe Kebaya BROKAT Putih", "wardrobe").join()).toMatch(/kapital/);
    expect(mallTitleIssues("Delova Wardrobe Kebaya Premium Murah COD", "wardrobe").join()).toMatch(/premium, murah, cod/);
  });
  it("brand dan ukuran tidak dihitung full kapital", () => {
    expect(mallTitleIssues("DELOVA WARDROBE Kebaya Putih XL", "wardrobe")).toEqual([]);
  });
});

describe("deskripsi menurut Panduan Mall", () => {
  const ok = "Kebaya modern bahan brokat lembut nyaman dipakai acara lamaran dan wisuda. Size chart: LD 96 cm, panjang baju 100 cm.";
  it("menerima deskripsi ≥15 kata dengan size chart", () => expect(mallDescriptionIssues(ok, "wardrobe")).toEqual([]));
  it("menolak terlalu pendek, link/telepon/sosmed, dan tanpa size chart", () => {
    expect(mallDescriptionIssues("Kebaya cantik.", "wardrobe").length).toBe(2);
    expect(mallDescriptionIssues(ok + " Order lewat instagram atau WA 0812 3456 7890", "wardrobe").join()).toMatch(/instagram/);
    expect(mallDescriptionIssues(ok + " cek www.tokolain.com", "wardrobe").join()).toMatch(/website/);
  });
  it("scarf juga butuh ukuran (produk fashion)", () => {
    expect(mallDescriptionIssues("Pashmina viscose lembut jatuh mudah dibentuk nyaman untuk harian maupun acara resmi kantor dan kampus.", "scarf").join()).toMatch(/panduan ukuran/);
  });
});

describe("rubrik memuat parameter Mall", () => {
  it("checkTitle/checkDescription menyertakan mall_*", () => {
    expect(checkTitle("Delova Wardrobe - Kebaya Brokat Modern Putih", "wardrobe", SHOPEE_LIMITS).find((c) => c.id === "mall_judul")?.score).toBe(15);
    expect(checkDescription("pendek", "wardrobe", SHOPEE_LIMITS).find((c) => c.id === "mall_deskripsi")!.score).toBeLessThan(15);
  });
});

describe("aturan toko", () => {
  it("nama toko wajib 'Official Store'", () => {
    expect(checkShopName("Delova Wardrobe Official Store", "wardrobe").ok).toBe(true);
    expect(checkShopName("Delova Wardrobe Official Shop", "wardrobe").ok).toBe(false);
    expect(checkShopName("Delova Kids", "kids").ok).toBe(false);
  });
  it("username memuat merek tanpa angka", () => {
    expect(checkUsername("delovawardrobe", "wardrobe").ok).toBe(true);
    expect(checkUsername("budi.santoso", "wardrobe").ok).toBe(false);
    expect(checkUsername("delova123", "wardrobe").ok).toBe(false);
  });
  it("deskripsi toko", () => {
    const good = "Delova Wardrobe Official Store adalah akun resmi dari Delova Wardrobe di platform Shopee. Chat dibalas Senin-Sabtu 08.00-17.00 WIB.";
    expect(checkShopDescription(good, "wardrobe").ok).toBe(true);
    expect(checkShopDescription("Toko kebaya murah", "wardrobe").ok).toBe(false);
    expect(checkShopDescription(good + " ".padEnd(500, "x"), "wardrobe").ok).toBe(false);
    expect(checkShopDescription(good + " IG: instagram.com/delova", "wardrobe").ok).toBe(false);
  });
  it("jumlah SKU", () => {
    expect(checkSkuCount(5).ok).toBe(false);
    expect(checkSkuCount(12).ok).toBe(true);
    expect(checkSkuCount(30).note).toBe("30 SKU aktif.");
  });
  it("audit produk: foto <3 dan duplikasi", () => {
    const a = auditProductMall({ item_id: 1, item_name: "Delova Wardrobe Kebaya Brokat Putih", description: "Kebaya modern bahan brokat lembut nyaman dipakai acara lamaran dan wisuda dengan size chart lengkap ukuran: LD 96", image: { image_url_list: ["a", "b"] } }, "wardrobe");
    expect(a.issues).toEqual(["Foto: 2 (Mall: minimal 3 foto/SKU)"]);
    expect(duplicateNames([{ item_id: 1, item_name: "A B" }, { item_id: 2, item_name: "a b" }, { item_id: 3, item_name: "C" }])).toEqual([{ name: "a b", item_ids: [1, 2] }]);
  });
  it("12 aturan tercatat", () => expect(MALL_RULES.map((r) => r.no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
});
