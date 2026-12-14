import { describe, expect, it } from "vitest";
import { clearEdgeStrips } from "@/lib/imaging/edge-strip";

const W = 400;
const H = 300;
const GREEN = [20, 200, 90];
const GREY = [150, 150, 165];
const BOOK = [120, 90, 60];

function picture(paint: (x: number, y: number) => number[] | null) {
  const d = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) d.set(paint(x, y) ?? GREEN, (y * W + x) * 3);
  return d;
}
const at = (d: Uint8Array, x: number, y: number) => [...d.slice((y * W + x) * 3, (y * W + x) * 3 + 3)];
const inBook = (x: number, y: number) => x > 150 && x < 260 && y > 80 && y < 200;

describe("a strip of wall at the edge of the frame", () => {
  it("is painted with the backdrop beside it, slanted or not; the book is not touched", () => {
    // a slanted strip, 4 to 16 pixels wide, along the left side
    const d = picture((x, y) => (x < 16 - (12 * y) / H ? GREY : inBook(x, y) ? BOOK : null));
    expect(clearEdgeStrips(d, W, H)).toBe(1);
    for (const y of [0, 100, 299]) for (let x = 0; x < 20; x++) expect(at(d, x, y)).toEqual(GREEN);
    expect(at(d, 200, 140)).toEqual(BOOK);
  });

  it("something that reaches the edge but is not a strip is left as it is", () => {
    // a book that touches the left edge and goes far in
    const touching = picture((x, y) => (x < 120 && y > 80 && y < 220 ? BOOK : null));
    const before = touching.slice();
    expect(clearEdgeStrips(touching, W, H)).toBe(0);
    expect(touching).toEqual(before);
    // a small thing at the edge, along a short part of the side only (a ribbon, a ruler's end)
    const small = picture((x, y) => (x < 10 && y > 100 && y < 150 ? BOOK : null));
    expect(clearEdgeStrips(small, W, H)).toBe(0);
    // a book close to the edge but not touching it
    const near = picture((x, y) => (x > 8 && x < 25 && y > 10 && y < 290 ? BOOK : null));
    expect(clearEdgeStrips(near, W, H)).toBe(0);
    // no green screen at all
    const white = picture(() => [240, 240, 240]);
    const same = white.slice();
    clearEdgeStrips(white, W, H);
    expect(white).toEqual(same);
  });
});
