import { describe, it, expect } from "vitest";
import { validateItems } from "../src/lib/flashSale";

describe("validateItems flash sale", () => {
  it("menerima item tanpa varian yang lengkap", () => {
    expect(validateItems([{ item_id: 1, purchase_limit: 2, item_input_promo_price: 5000, item_stock: 10 }])).toEqual([]);
  });
  it("menerima item bervarian dengan models", () => {
    expect(validateItems([{ item_id: 1, purchase_limit: 1, models: [{ model_id: 9, input_promo_price: 5000, stock: 3 }] }])).toEqual([]);
  });
  it("menerima purchase_limit 0, menolak hilang/stock 0, dan campuran models + harga item", () => {
    expect(validateItems([{ item_id: 1, purchase_limit: 0, models: [{ model_id: 9, input_promo_price: 5000, stock: 3 }] }])).toEqual([]);
    expect(validateItems([{ item_id: 1, models: [{ model_id: 9, input_promo_price: 5000, stock: 0 }] }]).length).toBe(2);
    expect(validateItems([{ item_id: 2, purchase_limit: 1, item_input_promo_price: 1000, models: [{ model_id: 9, input_promo_price: 5000, stock: 1 }] }]).length).toBe(1);
  });
  it("menolak item tanpa varian tanpa stok/harga dan duplikat", () => {
    expect(validateItems([{ item_id: 3, purchase_limit: 1 }]).length).toBe(2);
    expect(validateItems([
      { item_id: 4, purchase_limit: 1, item_input_promo_price: 1, item_stock: 1 },
      { item_id: 4, purchase_limit: 1, item_input_promo_price: 1, item_stock: 1 },
    ])).toEqual(["item 4: duplikat"]);
  });
});
