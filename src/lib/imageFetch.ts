/** Ambil gambar dari URL publik dengan pengaman (HTTPS, bukan alamat privat, batas ukuran) dan cek rasio 1:1 untuk cover Shopee. */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const MAX_BYTES = 10 * 1024 * 1024;
export const MIN_SIDE = 500; // Panduan Shopee Mall: resolusi di atas 500 x 500 (batas Shopee sendiri 330)

const privateIp = (ip: string) =>
  /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || ip === "::1" || /^(fc|fd|fe80)/i.test(ip) || ip.startsWith("::ffff:");

export function dimensions(b: Uint8Array): { type: "png" | "jpeg"; w: number; h: number } | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { type: "png", w: dv.getUint32(16), h: dv.getUint32(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: "jpeg", h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
      i += 2 + ((b[i + 2] << 8) | b[i + 3]);
    }
  }
  return null;
}

export function checkCover(b: Uint8Array): { mime: string; ext: string; w: number; h: number } {
  if (b.length > MAX_BYTES) throw new Error(`Gambar ${(b.length / 1048576).toFixed(1)} MB, maksimal 10 MB.`);
  const d = dimensions(b);
  if (!d) throw new Error("Format gambar harus JPG atau PNG.");
  if (d.w < MIN_SIDE || d.h < MIN_SIDE) throw new Error(`Gambar ${d.w}x${d.h}; sisi minimal ${MIN_SIDE}px.`);
  if (Math.abs(d.w - d.h) / Math.max(d.w, d.h) > 0.02) throw new Error(`Gambar ${d.w}x${d.h} tidak persegi (cover Shopee wajib rasio 1:1).`);
  return { mime: d.type === "png" ? "image/png" : "image/jpeg", ext: d.type === "png" ? "png" : "jpg", w: d.w, h: d.h };
}

export async function fetchImage(url: string): Promise<Uint8Array> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error("URL gambar tidak valid."); }
  if (u.protocol !== "https:" || u.username || u.password) throw new Error("URL gambar harus HTTPS tanpa kredensial.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => { throw new Error("Host gambar tidak ditemukan."); })).map((x) => x.address);
  if (!ips.length || ips.some(privateIp)) throw new Error("URL gambar mengarah ke alamat privat.");
  const res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Gagal mengunduh gambar (HTTP ${res.status}).`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_BYTES) throw new Error("Gambar lebih dari 10 MB.");
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error("Gambar lebih dari 10 MB.");
  return buf;
}
