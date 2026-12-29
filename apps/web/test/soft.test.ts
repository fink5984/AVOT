import { describe, expect, it } from "vitest";
import { isSoftPhoto, softWarning } from "@/lib/capture/soft";

const p = (sharpness: number | null) => ({ quality: sharpness === null ? null : { metrics: { sharpness } } });

describe("soft (out of focus) photos", () => {
  it("a photo is soft below 120, sharp above; not measured is neither", () => {
    expect(isSoftPhoto(p(49.6))).toBe(true);
    expect(isSoftPhoto(p(119))).toBe(true);
    expect(isSoftPhoto(p(180))).toBe(false);
    expect(isSoftPhoto(p(null))).toBe(false);
    expect(isSoftPhoto({ quality: { blurSuspect: true, metrics: {} } })).toBe(true);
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
  it("a small object on a big frame says nothing about focus: never soft, never counted", () => {
    const small = { quality: { metrics: { sharpness: 45 } }, processed: { warnings: ["TOO_SMALL"] } };
    expect(isSoftPhoto(small)).toBe(false);
    expect(softWarning([small, small, small]).warn).toBe(false);
    expect(softWarning([small, small, small]).measured).toBe(0);
    // a big object in the same state is still judged
    expect(isSoftPhoto({ quality: { metrics: { sharpness: 45 } }, processed: { warnings: ["TOUCHES_FRAME"] } })).toBe(true);
  });
  it("the healthy day and the soft session of the real data tell apart", () => {
    // per-item medians measured on the live data: healthy 220-500, the unfocused session 32-100
    for (const m of [220, 290, 420, 500]) expect(isSoftPhoto(p(m))).toBe(false);
    for (const m of [32, 45, 62, 100]) expect(isSoftPhoto(p(m))).toBe(true);
  });
});
