import { describe, expect, it } from "vitest";
import { nextDirect, nextMove, type Placed } from "../src/server/bidspirit/reorder";

/** the platform's move: the lots between the old and the new place shift one step towards the old place */
function adjust(lots: Placed[], id: string, to: number) {
  const lot = lots.find((l) => l.id === id)!;
  const from = lot.current;
  for (const l of lots) {
    if (l === lot) continue;
    if (to < from && l.current >= to && l.current < from) l.current++;
    else if (to > from && l.current > from && l.current <= to) l.current--;
  }
  lot.current = to;
}

function run(lots: Placed[], others: number[] = []) {
  let moves = 0;
  for (let guard = 0; guard < lots.length + 5; guard++) {
    const m = nextMove(lots, others);
    if (!m) break;
    adjust(lots, m.id, m.to);
    moves++;
  }
  return moves;
}

const make = (current: number[], desired: number[]): Placed[] => current.map((c, i) => ({ id: `l${i}`, current: c, desired: desired[i]! }));

describe("renumbering with the platform's move", () => {
  it("the first lot moved to the end is one request", () => {
    const n = 85;
    const lots = make(Array.from({ length: n }, (_, i) => i + 1), Array.from({ length: n }, (_, i) => (i === 0 ? n : i)));
    expect(run(lots)).toBe(1);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
  });

  it("a lot moved to the top is one request", () => {
    const lots = make([1, 2, 3, 4, 5], [2, 3, 4, 5, 1]);
    expect(run(lots)).toBe(1);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
  });

  it("two lots swapped", () => {
    const lots = make([1, 2, 3], [2, 1, 3]);
    expect(run(lots)).toBe(1);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
  });

  it("a gap that closed: numbers shift down without anyone asking for a taken number", () => {
    const lots = make([1, 2, 4, 5], [1, 2, 3, 4]);
    run(lots);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
  });

  it("a number opened at the top (a new lot goes in at 1): the rest move up from the highest", () => {
    const lots = make([1, 2, 3], [2, 3, 4]);
    run(lots);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
  });

  it("a move that would shift a lot that is not part of the run is left alone", () => {
    const lots = make([1, 3], [3, 1]);
    expect(nextMove(lots, [2])).toBeNull();
  });

  it("nothing to do when the numbers already match", () => {
    expect(nextMove(make([1, 2, 3], [1, 2, 3]), [])).toBeNull();
  });
});

/** single saves: a number is taken only when nobody holds it (the platform refuses otherwise) */
function direct(lots: Placed[], others: number[]) {
  const steps: { id: string; to: number }[] = [];
  for (let guard = 0; guard < lots.length * 2 + 5; guard++) {
    const m = nextDirect(lots, others, 9500);
    if (!m) break;
    expect([...lots.map((l) => l.current), ...others]).not.toContain(m.to); // never asks for a held number
    lots.find((l) => l.id === m.id)!.current = m.to;
    steps.push(m);
  }
  return steps;
}

describe("lots that only swap numbers among themselves, with strangers between", () => {
  it("the catalog 10 case: 24 -> 169 -> 30 -> 151 -> 24, strangers everywhere else: one parks, the rest take their numbers, it comes back", () => {
    const lots: Placed[] = [
      { id: "a", current: 24, desired: 169 },
      { id: "b", current: 169, desired: 30 },
      { id: "c", current: 30, desired: 151 },
      { id: "d", current: 151, desired: 24 },
    ];
    const others = Array.from({ length: 200 }, (_, i) => i + 1).filter((n) => ![24, 30, 151, 169].includes(n));
    const steps = direct(lots, others);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
    expect(steps).toHaveLength(5);
    expect(steps.filter((s) => s.to >= 9500)).toHaveLength(1);
  });

  it("a plain swap of two lots is three saves", () => {
    const lots: Placed[] = [{ id: "a", current: 2, desired: 5 }, { id: "b", current: 5, desired: 2 }];
    expect(direct(lots, [1, 3, 4, 6])).toHaveLength(3);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
  });

  it("a chain ending on a free number needs no parking", () => {
    const lots: Placed[] = [{ id: "a", current: 2, desired: 3 }, { id: "b", current: 3, desired: 4 }];
    const steps = direct(lots, [1]);
    expect(steps).toEqual([{ id: "b", to: 4 }, { id: "a", to: 3 }]);
  });

  it("a lot whose number is held by a stranger is left alone (and never parked)", () => {
    const lots: Placed[] = [{ id: "a", current: 2, desired: 7 }];
    expect(direct(lots, [7])).toEqual([]);
    expect(lots[0]!.current).toBe(2);
  });

  it("the parking number skips numbers already held", () => {
    const lots: Placed[] = [{ id: "a", current: 1, desired: 2 }, { id: "b", current: 2, desired: 1 }];
    const steps = direct(lots, [9500, 9501]);
    expect(steps[0]!.to).toBe(9502);
    expect(lots.every((l) => l.current === l.desired)).toBe(true);
  });
});
