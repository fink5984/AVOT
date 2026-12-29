import { describe, expect, it } from "vitest";
import { isSoftPhoto, sharpnessOf, softWarning } from "@/lib/capture/soft";

const p = (sharpness: number | null, share: number | null = null, warnings: string[] = []) => ({
  quality: sharpness === null ? null : { metrics: { sharpness } },
  processed: share === null && !warnings.length ? null : { warnings, bounds: share === null ? null : { w: share, h: 1 } },
});

describe("soft (out of focus) photos", () => {
  it("a photo is soft below 150, sharp above; not measured is neither", () => {
    expect(isSoftPhoto(p(49.6))).toBe(true);
    expect(isSoftPhoto(p(149))).toBe(true);
    expect(isSoftPhoto(p(180))).toBe(false);
    expect(isSoftPhoto(p(null))).toBe(false);
    expect(isSoftPhoto({ quality: { blurSuspect: true, metrics: {} } })).toBe(true);
  });
  it("the number is brought back to 'the object fills a third of the frame' before it is judged", () => {
    // the bookmark of item 1698: the whole frame read 45-50, the object filled 2.6% -> sharp in fact
    expect(sharpnessOf(p(47.7, 0.0265))!).toBeGreaterThan(500);
    expect(isSoftPhoto(p(47.7, 0.0265))).toBe(false);
    // a book that fills 18% of the frame and reads 114 (a healthy one) is not soft, the same number on a full frame is
    expect(isSoftPhoto(p(114.5, 0.186))).toBe(false);
    expect(isSoftPhoto(p(114.5, 0.6))).toBe(true);
    // an object that fills the frame is judged by the raw number
    expect(sharpnessOf(p(300, 0.5))).toBe(300);
    // a small object that is really soft is still caught
    expect(isSoftPhoto(p(4, 0.1))).toBe(true);
  });
  it("an object that was not located: 'too small' says nothing, anything else is taken as it is", () => {
    expect(isSoftPhoto(p(45, null, ["TOO_SMALL"]))).toBe(false);
    expect(softWarning([p(45, null, ["TOO_SMALL"]), p(45, null, ["TOO_SMALL"]), p(45, null, ["TOO_SMALL"])]).measured).toBe(0);
    expect(isSoftPhoto(p(45, null, ["TOUCHES_FRAME"]))).toBe(true);
    expect(isSoftPhoto(p(45, 0.002))).toBe(false); // a speck, the position is a guess
  });
  it("warns when two of the newest three are soft, or the newest is very soft", () => {
    expect(softWarning([p(40), p(70), p(300)]).warn).toBe(true);
    expect(softWarning([p(300), p(70), p(40)]).warn).toBe(true);
    expect(softWarning([p(50)]).warn).toBe(true); // the first shot after power-up, very soft
    expect(softWarning([p(90)]).warn).toBe(false); // one mildly soft photo: a plain cover, perhaps
    expect(softWarning([p(300), p(90), p(400)]).warn).toBe(false);
    expect(softWarning([p(400), p(450)]).warn).toBe(false);
  });
  it("only the newest three count, and photos not measured yet are waited for", () => {
    expect(softWarning([p(300), p(400), p(500), p(30), p(30)]).warn).toBe(false);
    const w = softWarning([p(null), p(40), p(80)]);
    expect(w).toMatchObject({ warn: true, measured: 2, waiting: true });
  });
  it("the healthy day and the soft session of the real data tell apart (full frames)", () => {
    for (const m of [220, 290, 420, 500]) expect(isSoftPhoto(p(m, 0.5))).toBe(false);
    for (const m of [32, 45, 62, 100]) expect(isSoftPhoto(p(m, 0.5))).toBe(true);
  });
});
