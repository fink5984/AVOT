import { describe, expect, it } from "vitest";
import { applyMove } from "../src/lib/lot-order";

const lots = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `l${i + 1}`, lotNumber: i + 1 }));
const numbers = (l: { id: string; lotNumber: number }[]) => Object.fromEntries(l.map((x) => [x.id, x.lotNumber]));

describe("applyMove", () => {
  it("the first lot to the end: everyone steps down, the numbers stay 1..n", () => {
    const r = applyMove(lots(5), "l1", 5);
    expect(numbers(r)).toEqual({ l1: 5, l2: 1, l3: 2, l4: 3, l5: 4 });
  });
  it("a lot to the top", () => {
    expect(numbers(applyMove(lots(5), "l4", 1))).toEqual({ l1: 2, l2: 3, l3: 4, l4: 1, l5: 5 });
  });
  it("a lot dropped where it was changes nothing", () => {
    const l = lots(3);
    expect(applyMove(l, "l2", 2)).toBe(l);
  });
  it("two moves in a row end in the same numbers the server would reach", () => {
    const r = applyMove(applyMove(lots(6), "l1", 6), "l6", 1);
    expect(new Set(r.map((x) => x.lotNumber)).size).toBe(6);
    expect(numbers(r).l6).toBe(1);
  });
});
