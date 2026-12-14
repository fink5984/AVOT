import "server-only";
import sharp from "sharp";
import { effectiveFormat, parseHexColor, type PhotoProcessing } from "@avot/shared";

/*
 * The finished picture of an object photo, from the untouched original and the model's mask. Nothing is redrawn: the
 * item's pixels are the camera's own, at their own size and proportions (never stretched; space is added around them).
 * What is added: the backdrop colour, one equal brightness gain for all three channels, and a soft shadow underneath.
 */

export interface Oriented {
  data: Buffer | Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export interface Composed {
  data: Buffer;
  mime: "image/jpeg" | "image/png";
  ext: "jpg" | "png";
  width: number;
  height: number;
  /** the item alone on transparency, same geometry as `data` (for the cover) */
  cutout: Buffer;
  bounds: { x: number; y: number; w: number; h: number };
}

const MAX_GAIN = 1.25;
const SHADOW_STRENGTH = 0.22;

/** Where the item meets the ground: the middle and width of its lowest band. */
function baseOf(rgba: Buffer, width: number, height: number, band: number): { x: number; y: number; rx: number; ry: number } | null {
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = height - 1; y >= 0 && (bottom < 0 || y > bottom - band); y--) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3]! < 128) continue;
      if (bottom < 0) bottom = y;
      if (x < left) left = x;
      if (x > right) right = x;
    }
  }
  if (bottom < 0) return null;
  const rx = Math.max(4, (right - left) * 0.52);
  return { x: (left + right) / 2, y: bottom - band * 0.3, rx, ry: Math.max(3, rx * 0.16) };
}

/** The mask at the photo's size, with the person's brush strokes on top. */
export async function photoAlpha(mask: Buffer, width: number, height: number, forced: Uint8Array | null): Promise<Uint8Array> {
  const { data, info } = await sharp(mask).resize(width, height, { fit: "fill", kernel: "cubic" }).toColourspace("b-w").raw().toBuffer({ resolveWithObject: true });
  const alpha = new Uint8Array(width * height);
  for (let i = 0; i < alpha.length; i++) {
    const v = data[i * info.channels]!;
    // faint haze far from the item is not part of it
    alpha[i] = forced?.[i] === 1 ? 0 : forced?.[i] === 2 ? 255 : v < 12 ? 0 : v > 243 ? 255 : v;
  }
  return alpha;
}

/** null when the mask holds nothing: the photo is then left as it is and sent to a person. */
export async function composeObject(img: Oriented, alpha: Uint8Array, processing: PhotoProcessing): Promise<Composed | null> {
  const s = processing.settings;
  const { width: W, height: H } = img;
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  const histogram = new Uint32Array(256);
  let solid = 0;
  for (let y = 0, i = 0; y < H; y++) {
    for (let x = 0; x < W; x++, i++) {
      if (alpha[i]! < 26) continue;
      if (x < x0) x0 = x;
      if (x >= x1) x1 = x + 1;
      if (y < y0) y0 = y;
      if (y >= y1) y1 = y + 1;
      if (alpha[i]! > 230) {
        histogram[Math.round(0.299 * img.data[i * 3]! + 0.587 * img.data[i * 3 + 1]! + 0.114 * img.data[i * 3 + 2]!)]!++;
        solid++;
      }
    }
  }
  if (x1 <= x0 || y1 <= y0 || solid < W * H * 0.002) return null;

  // the brightest 2% of the item set the gain; it never darkens and never lifts more than MAX_GAIN
  let p98 = 255;
  for (let v = 255, seen = 0; v >= 0; v--) {
    seen += histogram[v]!;
    if (seen >= solid * 0.02) {
      p98 = v;
      break;
    }
  }
  const gain = Math.min(MAX_GAIN, Math.max(1, 215 / Math.max(1, p98)));

  const manual = processing.edits?.crop;
  const box = manual
    ? { x: Math.round(manual.x * W), y: Math.round(manual.y * H), w: Math.round(manual.w * W), h: Math.round(manual.h * H) }
    : s.autoCrop
      ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
      : { x: 0, y: 0, w: W, h: H };
  box.x = Math.min(W - 1, Math.max(0, box.x));
  box.y = Math.min(H - 1, Math.max(0, box.y));
  box.w = Math.max(1, Math.min(W - box.x, box.w));
  box.h = Math.max(1, Math.min(H - box.y, box.h));
  const pad = manual || !s.autoCrop ? 0 : Math.round((Math.max(box.w, box.h) * s.marginPct) / 100);
  const cw = box.w + 2 * pad;
  const ch = box.h + 2 * pad;

  const rgba = Buffer.alloc(cw * ch * 4);
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const i = (box.y + y) * W + box.x + x;
      const o = ((y + pad) * cw + x + pad) * 4;
      rgba[o] = Math.min(255, Math.round(img.data[i * 3]! * gain));
      rgba[o + 1] = Math.min(255, Math.round(img.data[i * 3 + 1]! * gain));
      rgba[o + 2] = Math.min(255, Math.round(img.data[i * 3 + 2]! * gain));
      rgba[o + 3] = alpha[i]!;
    }
  }
  const raw = { raw: { width: cw, height: ch, channels: 4 as const } };
  const cutout = await sharp(rgba, raw).webp({ quality: 92, alphaQuality: 100 }).toBuffer();

  let out = sharp(rgba, raw);
  if (s.background !== "transparent") {
    const [r, g, b] = parseHexColor(s.background);
    // a soft contact shadow under whatever the item stands on (the lowest part of it), and nowhere else
    const base = baseOf(rgba, cw, ch, Math.max(2, Math.round(box.h * 0.06)));
    const flat = Buffer.alloc(cw * ch * 3);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const i = y * cw + x;
        const d = base ? ((x - base.x) / base.rx) ** 2 + ((y - base.y) / base.ry) ** 2 : 9;
        // it fades out before the picture's edge, so the frame never cuts it into a straight line
        const inside = Math.min(1, Math.min(x, y, cw - 1 - x, ch - 1 - y) / Math.max(1, pad));
        const shade = d < 4 ? 1 - SHADOW_STRENGTH * inside * Math.exp(-2 * d) : 1;
        const a = rgba[i * 4 + 3]! / 255;
        flat[i * 3] = Math.round(rgba[i * 4]! * a + r * shade * (1 - a));
        flat[i * 3 + 1] = Math.round(rgba[i * 4 + 1]! * a + g * shade * (1 - a));
        flat[i * 3 + 2] = Math.round(rgba[i * 4 + 2]! * a + b * shade * (1 - a));
      }
    }
    out = sharp(flat, { raw: { width: cw, height: ch, channels: 3 } });
  }
  const png = effectiveFormat(s) === "png";
  const data = png ? await out.png().toBuffer() : await out.jpeg({ quality: s.jpegQuality, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
  return {
    data,
    mime: png ? "image/png" : "image/jpeg",
    ext: png ? "png" : "jpg",
    width: cw,
    height: ch,
    cutout,
    bounds: { x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H },
  };
}
