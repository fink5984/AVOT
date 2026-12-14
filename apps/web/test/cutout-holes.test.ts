import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { openHoles } from "@/server/cutout/holes";

/*
 * The finger rings of sugar tongs (item 10001254): the first mask took the styrofoam inside them for part of the item.
 * The close look opens such an area, but never patches of a pale glint on the metal.
 */
const W = 400;
const H = 400;
const png = (data: Buffer, w: number, h: number) => sharp(data, { raw: { width: w, height: h, channels: 1 } }).png().toBuffer();

// pale backdrop, a dark ring (radius 70..100) with the backdrop showing inside it; the first mask is the whole disk
const rgb = Buffer.alloc(W * H * 3);
const disk = Buffer.alloc(W * H);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const d = Math.hypot(x - 200, y - 200);
    rgb.fill(d >= 70 && d <= 100 ? 50 : 200, (y * W + x) * 3, (y * W + x) * 3 + 3);
    disk[y * W + x] = d <= 100 ? 255 : 0;
  }
}

/** A close look that answers with its own drawing, at the size of the crop it is given. */
const lookThat = (background: (fx: number, fy: number) => boolean) => async (crop: Buffer) => {
  const m = await sharp(crop).metadata();
  const out = Buffer.alloc(m.width! * m.height!);
  for (let y = 0; y < m.height!; y++) for (let x = 0; x < m.width!; x++) out[y * m.width! + x] = background(x / m.width! - 0.5, y / m.height! - 0.5) ? 0 : 255;
  return png(out, m.width!, m.height!);
};

const alphaAt = async (mask: Buffer, x: number, y: number) => (await sharp(mask).raw().toColourspace("b-w").toBuffer())[y * W + x]!;

describe("the second look at openings", () => {
  const picture = { data: rgb, width: W, height: H };

  it("opens a ring the first mask filled, and keeps the metal", async () => {
    // the crop is centred on the opening and 2.2 times its size
    const r = await openHoles(picture, await png(disk, W, H), lookThat((fx, fy) => Math.hypot(fx, fy) < 70 / (140 * 2.2)));
    expect(r.looks).toBe(1);
    expect(await alphaAt(r.mask, 200, 200)).toBe(0);
    expect(await alphaAt(r.mask, 200, 115)).toBe(255);
  });

  it("leaves a pale area alone when the close look takes only a patch of it", async () => {
    const r = await openHoles(picture, await png(disk, W, H), lookThat((fx, fy) => fx < -0.05 && Math.abs(fy) < 0.1));
    expect(r.looks).toBe(1);
    expect(r.opened).toBe(0);
    expect(await alphaAt(r.mask, 200, 200)).toBe(255);
  });
});
