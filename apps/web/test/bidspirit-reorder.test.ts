import { describe, expect, it } from "vitest";
import { nextMove, type Placed } from "../src/server/bidspirit/reorder";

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
