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

/** the cover embeds pictures at most this large; one page cut out of a two-page photo is then still sharp */
const MAX_EDGE = 2600;
/** how far a pixel may be from the flat backdrop colour (JPEG noise) and still be backdrop */
const BACKDROP_TOLERANCE = 12;

/**
 * Clears a flat backdrop colour from the frame inwards (the same geometry, only transparency added). Only what is
 * connected to the frame is cleared, so white inside the item stays. null when there was no such backdrop.
 */
export async function clearBackdrop(input: Buffer, colour: [number, number, number]): Promise<Buffer | null> {
  const { data, info } = await sharp(input).rotate().resize({ width: MAX_EDGE, height: MAX_EDGE, fit: "inside", withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const near = (i: number) => Math.abs(data[i * 4]! - colour[0]) <= BACKDROP_TOLERANCE && Math.abs(data[i * 4 + 1]! - colour[1]) <= BACKDROP_TOLERANCE && Math.abs(data[i * 4 + 2]! - colour[2]) <= BACKDROP_TOLERANCE;
  const cleared = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let top = 0;
  const push = (i: number) => {
    if (!cleared[i] && near(i)) {
      cleared[i] = 1;
      stack[top++] = i;
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  let count = 0;
  while (top) {
    const p = stack[--top]!;
    count++;
    const x = p % w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w);
    if (p < w * (h - 1)) push(p + w);
  }
  if (count < w * h * 0.03) return null;
  // the one pixel beside the backdrop is half mixed with it: half transparent, so no light rim shows on a dark cover
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (cleared[i]) data[i * 4 + 3] = 0;
      else if ((x > 0 && cleared[i - 1]) || (x < w - 1 && cleared[i + 1]) || (y > 0 && cleared[i - w]) || (y < h - 1 && cleared[i + w])) data[i * 4 + 3] = 110;
    }
  }
  const png = await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 1 }).toBuffer();
  return sharp(await keepItemOnly(png)).webp({ quality: 92, alphaQuality: 100 }).toBuffer();
}

/** four corners of a page as fractions of the picture: top-left, top-right, bottom-right, bottom-left */
export type Quad = [number, number][];

/** how much shorter one side of a photographed page may be than the side facing it */
const OPPOSITE_SIDES = 0.75;

/**
 * A usable page shape: inside the picture, convex, in the expected order, of a real size, and still a page - a corner
 * marked in the middle of the paper leaves a convex shape that would cut half the title away.
 */
export function validQuad(quad: Quad | null | undefined): Quad | null {
  if (!quad || quad.length !== 4 || quad.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || x < -0.01 || x > 1.01 || y < -0.01 || y > 1.01)) return null;
  const q = quad.map(([x, y]) => [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))] as [number, number]);
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = q[i]!;
    const [bx, by] = q[(i + 1) % 4]!;
    const [cx, cy] = q[(i + 2) % 4]!;
    // clockwise on screen, turning the same way at every corner
    if ((bx - ax) * (cy - by) - (by - ay) * (cx - bx) <= 0) return null;
    area += ax * by - bx * ay;
  }
  const side = (i: number) => Math.hypot(q[(i + 1) % 4]![0] - q[i]![0], q[(i + 1) % 4]![1] - q[i]![1]);
  const alike = (a: number, b: number) => Math.min(a, b) >= Math.max(a, b) * OPPOSITE_SIDES;
  if (!alike(side(0), side(2)) || !alike(side(1), side(3))) return null;
  return area / 2 >= 0.04 ? q : null;
}

/** Solves the 3x3 homography that maps (u, v) of the straight page to (x, y) of the photo. */
function homography(from: [number, number][], to: [number, number][]): number[] {
  const m: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = from[i]!;
    const [x, y] = to[i]!;
    m.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    m.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }
  for (let c = 0; c < 8; c++) {
    let best = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[best]![c]!)) best = r;
    [m[c], m[best]] = [m[best]!, m[c]!];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = m[r]![c]! / m[c]![c]!;
      for (let k = c; k < 9; k++) m[r]![k] = m[r]![k]! - f * m[c]![k]!;
    }
  }
  return m.map((row, i) => row[8]! / row[i]!);
}

/**
 * Cuts a tilted page out of a photo and lays it straight: a perspective transform only (every output pixel is read from
 * the photo, nothing is drawn). A small margin keeps the page's own edge.
 */
export async function straightenPage(input: Buffer, quad: Quad, margin = 0.008): Promise<Buffer> {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width;
  const H = info.height;
  const cx = quad.reduce((s, p) => s + p[0], 0) / 4;
  const cy = quad.reduce((s, p) => s + p[1], 0) / 4;
  const corners = squareUp(quad.map(([x, y]) => [(x + (x - cx) * margin * 2) * W, (y + (y - cy) * margin * 2) * H] as [number, number]));
  const length = (a: number, b: number) => Math.hypot(corners[a]![0] - corners[b]![0], corners[a]![1] - corners[b]![1]);
  const w = Math.max(1, Math.round((length(0, 1) + length(3, 2)) / 2));
  const h = Math.max(1, Math.round((length(0, 3) + length(1, 2)) / 2));
  const [a, b, c, d, e, f, g, k] = homography([[0, 0], [w, 0], [w, h], [0, h]], corners) as [number, number, number, number, number, number, number, number];
  const result = Buffer.alloc(w * h * 4);
  for (let v = 0; v < h; v++) {
    for (let u = 0; u < w; u++) {
      const z = g * (u + 0.5) + k * (v + 0.5) + 1;
      const x = (a * (u + 0.5) + b * (v + 0.5) + c) / z - 0.5;
      const y = (d * (u + 0.5) + e * (v + 0.5) + f) / z - 0.5;
      if (x < -0.5 || y < -0.5 || x > W - 0.5 || y > H - 0.5) continue;
      const x0 = Math.max(0, Math.min(W - 1, Math.floor(x)));
      const y0 = Math.max(0, Math.min(H - 1, Math.floor(y)));
      const x1 = Math.min(W - 1, x0 + 1);
      const y1 = Math.min(H - 1, y0 + 1);
      const fx = Math.min(1, Math.max(0, x - x0));
      const fy = Math.min(1, Math.max(0, y - y0));
      for (let ch = 0; ch < 4; ch++) {
        const top = data[(y0 * W + x0) * 4 + ch]! * (1 - fx) + data[(y0 * W + x1) * 4 + ch]! * fx;
        const bottom = data[(y1 * W + x0) * 4 + ch]! * (1 - fx) + data[(y1 * W + x1) * 4 + ch]! * fx;
        result[(v * w + u) * 4 + ch] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return sharp(result, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

/**
 * A page is (nearly) a rectangle. When the marked corners are not - one of them was put inside the page or beside it -
 * the page is taken as the turned rectangle that holds all four, so no part of it is cut off. Corners in pixels.
 */
export function squareUp(corners: Quad, tolerance = 2.5): Quad {
  const angle = (a: number, b: number) => (Math.atan2(corners[b]![1] - corners[a]![1], corners[b]![0] - corners[a]![0]) * 180) / Math.PI;
  const top = angle(0, 1);
  const bottom = angle(3, 2);
  // the side edges, measured from the vertical so that all four angles say the same thing: how far the page is turned
  const left = angle(0, 3) - 90;
  const right = angle(1, 2) - 90;
  if (Math.abs(top - bottom) <= tolerance && Math.abs(left - right) <= tolerance) return corners;
  const turn = (((top + bottom + left + right) / 4) * Math.PI) / 180;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  const flat = corners.map(([x, y]) => [x * cos + y * sin, -x * sin + y * cos] as const);
  const xs = flat.map((p) => p[0]);
  const ys = flat.map((p) => p[1]);
  const back = (u: number, v: number): [number, number] => [u * cos - v * sin, u * sin + v * cos];
  return [back(Math.min(...xs), Math.min(...ys)), back(Math.max(...xs), Math.min(...ys)), back(Math.max(...xs), Math.max(...ys)), back(Math.min(...xs), Math.max(...ys))];
}
