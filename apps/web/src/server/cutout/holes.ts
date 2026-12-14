import "server-only";
import sharp from "sharp";
import { countSet, dilate, erode, fillHoles, labelComponents } from "@/lib/imaging/raster";

/*
 * The second look. Seeing the whole photo at once, the model may take what shows THROUGH an opening (the finger rings of
 * sugar tongs, a handle) for part of the item. Large areas inside the mask that look like the backdrop are therefore
 * shown to the model again, close up. A pixel is removed only when BOTH agree: its colour is the backdrop's and the close
 * look says background. Polished silver that merely looks pale is kept by the second test.
 */

export interface Picture {
  /** RGB, 3 channels */
  data: Buffer | Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

const MAX_LOOKS = 4;
/** a candidate is at least this share of the item's own area */
const MIN_SHARE = 0.015;
/** the close look must call at least this share of a candidate background */
const MIN_AGREEMENT = 0.8;

/** The mask at the picture's size, with the openings the close looks found taken out. */
export async function openHoles(picture: Picture, mask: Buffer, look: (crop: Buffer) => Promise<Buffer>): Promise<{ mask: Buffer; looks: number; opened: number }> {
  const { data, width: w, height: h } = picture;
  const n = w * h;
  const grey = async (png: Buffer, toW: number, toH: number) => {
    const r = await sharp(png).resize(toW, toH, { fit: "fill", kernel: "cubic" }).toColourspace("b-w").raw().toBuffer({ resolveWithObject: true });
    const out = new Uint8Array(toW * toH);
    for (let i = 0; i < out.length; i++) out[i] = r.data[i * r.info.channels]!;
    return out;
  };
  const alpha = await grey(mask, w, h);
  const result = async (looks: number, opened: number) => ({
    mask: await sharp(Buffer.from(alpha.buffer), { raw: { width: w, height: h, channels: 1 } }).png().toBuffer(),
    looks,
    opened,
  });

  // the item's box, and the backdrop's colour around it
  let x0 = w, y0 = h, x1 = 0, y1 = 0, item = 0;
  for (let i = 0; i < n; i++) {
    if (alpha[i]! <= 128) continue;
    const x = i % w;
    const y = (i - x) / w;
    item++;
    if (x < x0) x0 = x;
    if (x >= x1) x1 = x + 1;
    if (y < y0) y0 = y;
    if (y >= y1) y1 = y + 1;
  }
  if (!item) return result(0, 0);
  const luma = (i: number) => 0.299 * data[i * 3]! + 0.587 * data[i * 3 + 1]! + 0.114 * data[i * 3 + 2]!;
  const chroma = (i: number) => Math.max(data[i * 3]!, data[i * 3 + 1]!, data[i * 3 + 2]!) - Math.min(data[i * 3]!, data[i * 3 + 1]!, data[i * 3 + 2]!);
  const lumas: number[] = [];
  const chromas: number[] = [];
  const mx = Math.round((x1 - x0) * 0.2);
  const my = Math.round((y1 - y0) * 0.2);
  for (let y = Math.max(0, y0 - my); y < Math.min(h, y1 + my); y += 4) {
    for (let x = Math.max(0, x0 - mx); x < Math.min(w, x1 + mx); x += 4) {
      const i = y * w + x;
      if (alpha[i]! < 20) {
        lumas.push(luma(i));
        chromas.push(chroma(i));
      }
    }
  }
  if (lumas.length < 50) return result(0, 0);
  const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1]!;
  const bgLuma = median(lumas);
  const bgChroma = median(chromas);

  let like = new Uint8Array(n);
  for (let i = 0; i < n; i++) like[i] = alpha[i]! > 128 && Math.abs(luma(i) - bgLuma) < 50 && Math.abs(chroma(i) - bgChroma) < 30 ? 1 : 0;
  // cuts the thin bridges to glints on the metal
  const r = Math.max(2, Math.round(Math.max(w, h) / 600));
  like = dilate(erode(like, w, h, r), w, h, r) as Uint8Array<ArrayBuffer>;
  const comps = labelComponents(like, w, h);
  const candidates: { c: number; area: number }[] = [];
  for (let c = 1; c <= comps.count; c++) if (comps.areas[c]! >= Math.max(600, item * MIN_SHARE)) candidates.push({ c, area: comps.areas[c]! });
  candidates.sort((a, b) => b.area - a.area);

  let looks = 0;
  let opened = 0;
  for (const { c } of candidates.slice(0, MAX_LOOKS)) {
    let region = new Uint8Array(n);
    let a = w, b = h, d = 0, e = 0;
    for (let i = 0; i < n; i++) {
      if (comps.labels[i] !== c) continue;
      region[i] = 1;
      const x = i % w;
      const y = (i - x) / w;
      if (x < a) a = x;
      if (x >= d) d = x + 1;
      if (y < b) b = y;
      if (y >= e) e = y + 1;
    }
    // the specks and texture of the backdrop inside the region belong to it
    // reaches past the pale part into the shadow along the opening's rim: there the close look, which is finer, decides
    region = dilate(fillHoles(region, w, h), w, h, Math.max(r * 2, Math.round(Math.sqrt(comps.areas[c]!) * 0.12))) as Uint8Array<ArrayBuffer>;
    if (!countSet(region)) continue;
    const pad = Math.round(Math.max(d - a, e - b) * 0.6);
    const box = { left: Math.max(0, a - pad), top: Math.max(0, b - pad), width: 0, height: 0 };
    box.width = Math.min(w, d + pad) - box.left;
    box.height = Math.min(h, e + pad) - box.top;
    const crop = await sharp(Buffer.from(data.buffer, data.byteOffset, data.length), { raw: { width: w, height: h, channels: 3 } })
      .extract(box)
      .jpeg({ quality: 95 })
      .toBuffer();
    const close = await grey(await look(crop), box.width, box.height);
    looks++;
    // an opening is background nearly all over. A glint on the metal is not: the close look takes only patches of it
    let core = 0;
    let gone = 0;
    for (let y = 0; y < box.height; y++) {
      for (let x = 0; x < box.width; x++) {
        if (comps.labels[(box.top + y) * w + box.left + x] !== c) continue;
        core++;
        if (close[y * box.width + x]! <= 128) gone++;
      }
    }
    if (gone < core * MIN_AGREEMENT) continue;
    for (let y = 0; y < box.height; y++) {
      for (let x = 0; x < box.width; x++) {
        const i = (box.top + y) * w + box.left + x;
        const v = close[y * box.width + x]!;
        if (region[i] && v < alpha[i]!) {
          if (alpha[i]! > 128 && v <= 128) opened++;
          alpha[i] = v;
        }
      }
    }
  }
  return result(looks, opened);
}
