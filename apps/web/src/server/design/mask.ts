import sharp from "sharp";

/* Cleaning the transparency of a cut-out. Pure image work (no storage, no database): unit tested. */

/** a separate piece smaller than this share of the largest one is not the item */
const MIN_PIECE = 0.12;
/** the mask is analysed at this size */
const SCAN_EDGE = 500;

/**
 * Keeps the item only (the geometry stays, so areas marked on the photo still fit; see trimToItem): the largest connected piece of the mask and other sizeable pieces that do not touch the frame
 * (a second volume). What is left of the studio - a strip of wall at the edge, a crumb - is made transparent, and the
 * picture is trimmed to what remains.
 */
export async function keepItemOnly(png: Buffer): Promise<Buffer> {
  const { width = 0, height = 0 } = await sharp(png).metadata();
  const small = await sharp(png).extractChannel(3).resize({ width: SCAN_EDGE, height: SCAN_EDGE, fit: "inside" }).raw().toBuffer({ resolveWithObject: true });
  const w = small.info.width;
  const h = small.info.height;
  const step = small.info.channels;
  const solid = (i: number) => small.data[i * step]! >= 128;
  const label = new Int32Array(w * h);
  const pieces: { id: number; size: number; border: boolean }[] = [];
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (label[i] || !solid(i)) continue;
    const piece = { id: pieces.length + 1, size: 0, border: false };
    pieces.push(piece);
    label[i] = piece.id;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % w;
      const y = (p / w) | 0;
      piece.size++;
      if (x <= 1 || y <= 1 || x >= w - 2 || y >= h - 2) piece.border = true;
      for (const n of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) {
        if (n >= 0 && !label[n] && solid(n)) {
          label[n] = piece.id;
          stack.push(n);
        }
      }
    }
  }
  const largest = pieces.reduce((a, b) => (b.size > a.size ? b : a), { id: 0, size: 0, border: false });
  if (!largest.id) return png;
  const kept = new Set(pieces.filter((p) => p.id === largest.id || (!p.border && p.size >= largest.size * MIN_PIECE)).map((p) => p.id));

  // the kept area, grown a little so the soft edge of the item stays
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  const mask = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!kept.has(label[y * w + x]!)) continue;
      mask[y * w + x] = 255;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
    }
  }
  const grown = await sharp(mask, { raw: { width: w, height: h, channels: 1 } }).blur(1.4).linear(8, 0).resize(width, height, { fit: "fill" }).toColourspace("b-w").raw().toBuffer({ resolveWithObject: true });
  const out = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < width * height; i++) {
    const a = i * 4 + 3;
    out.data[a] = Math.min(out.data[a]!, grown.data[i * grown.info.channels]!);
  }
  return sharp(out.data, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

/** Cuts the empty transparent frame away (a few pixels are kept around what is visible). */
export async function trimToItem(input: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let x0 = info.width, y0 = info.height, x1 = 0, y1 = 0;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[(y * info.width + x) * 4 + 3]! < 24) continue;
      if (x < x0) x0 = x;
      if (x >= x1) x1 = x + 1;
      if (y < y0) y0 = y;
      if (y >= y1) y1 = y + 1;
    }
  }
  if (x1 <= x0 || y1 <= y0) return input;
  const pad = 2;
  const left = Math.max(0, x0 - pad);
  const top = Math.max(0, y0 - pad);
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).extract({ left, top, width: Math.min(info.width, x1 + pad) - left, height: Math.min(info.height, y1 + pad) - top }).png().toBuffer();
}
