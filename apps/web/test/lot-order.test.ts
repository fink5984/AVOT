import { describe, expect, it } from "vitest";
import { applyBlockMove, applyMove } from "../src/lib/lot-order";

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

describe("applyBlockMove", () => {
  const after = (l: ReturnType<typeof lots>, ids: string[], to: number) => {
    const changes = applyBlockMove(l, ids, to);
    return l.map((x) => ({ id: x.id, n: changes.get(x.id) ?? x.lotNumber })).sort((a, b) => a.n - b.n).map((x) => x.id).join(" ");
  };
  it("three far lots go up together and keep their order; the rest close up around them", () => {
    expect(after(lots(8), ["l6", "l7", "l8"], 2)).toBe("l1 l6 l7 l8 l2 l3 l4 l5");
  });
  it("lots go down together", () => {
    expect(after(lots(8), ["l1", "l2"], 5)).toBe("l3 l4 l5 l6 l1 l2 l7 l8");
  });
  it("lots that are not next to each other come together, in the order they had", () => {
    expect(after(lots(8), ["l7", "l2", "l5"], 4)).toBe("l1 l3 l4 l2 l5 l7 l6 l8");
  });
  it("a place past the end is the end, and a place that does not fit them all is the last that does", () => {
    expect(after(lots(6), ["l1", "l2"], 99)).toBe("l3 l4 l5 l6 l1 l2");
    expect(after(lots(6), ["l1", "l2", "l3"], 5)).toBe("l4 l5 l6 l1 l2 l3");
  });
  it("the first of them ends at the number asked for, and the numbers stay the same set", () => {
    const l = lots(10);
    const changes = applyBlockMove(l, ["l9", "l10", "l3"], 6);
    expect(changes.get("l3")).toBe(6);
    expect(new Set(l.map((x) => changes.get(x.id) ?? x.lotNumber)).size).toBe(10);
  });
  it("a block already in that place changes nothing", () => {
    expect(applyBlockMove(lots(6), ["l3", "l4"], 3).size).toBe(0);
  });
  it("numbers that are not 1..n give back the numbers they used", () => {
    const l = [{ id: "a", lotNumber: 2 }, { id: "b", lotNumber: 5 }, { id: "c", lotNumber: 9 }];
    const r = applyBlockMove(l, ["c"], 1);
    expect([...r.entries()].sort()).toEqual([["a", 5], ["b", 9], ["c", 2]]);
  });
});
