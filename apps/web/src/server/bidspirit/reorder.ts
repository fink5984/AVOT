/*
 * Renumbering a catalog on the platform. When the order changes in AVOT (a lot dragged to another place, a lot taken out),
 * most lots get a new number. Saving each lot with its new number collides: the number it wants is still held by its
 * neighbour. The platform has its own "move this lot to number N" that shifts everything in between, so the usual change
 * is ONE request. This module only decides which lots to move, and in what order.
 */

export interface Placed {
  id: string;
  /** the number it holds on the platform now */
  current: number;
  /** the number AVOT wants */
  desired: number;
}

/** ids of a longest run of lots that already keep their relative order (strictly increasing `current` when listed by `desired`) */
function inOrder(sorted: Placed[]): Set<string> {
  const tails: number[] = [];
  const prev: number[] = new Array(sorted.length).fill(-1);
  for (let i = 0; i < sorted.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[tails[mid]!]!.current < sorted[i]!.current) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const keep = new Set<string>();
  for (let i = tails[tails.length - 1] ?? -1; i >= 0; i = prev[i]!) keep.add(sorted[i]!.id);
  return keep;
}

/**
 * The next lot to move, or null when nothing (more) can be done this way.
 * `mine` = the lots of this run that are on the platform; `others` = the numbers held there by anything else:
 * a move never shifts them, so a move whose range reaches one is left to the ordinary save.
 */
export function nextMove(mine: Placed[], others: number[]): { id: string; to: number } | null {
  const off = mine.filter((l) => l.current !== l.desired);
  if (!off.length) return null;
  const sorted = [...mine].sort((a, b) => a.desired - b.desired);
  const keep = inOrder(sorted);
  const free = (l: Placed) => !others.some((n) => n >= Math.min(l.current, l.desired) && n <= Math.max(l.current, l.desired));
  // 1. lots that jumped over others: moving each one puts the rest right as well
  const jumped = sorted.filter((l) => !keep.has(l.id) && l.current !== l.desired && free(l));
  if (jumped[0]) return { id: jumped[0].id, to: jumped[0].desired };
  // 2. everyone is in order but the numbers are off (a gap closed or opened): upwards from the top, then downwards from the bottom
  const up = off.filter((l) => l.desired > l.current && free(l)).sort((a, b) => b.desired - a.desired);
  if (up[0]) return { id: up[0].id, to: up[0].desired };
  const down = off.filter((l) => l.desired < l.current && free(l)).sort((a, b) => a.desired - b.desired);
  return down[0] ? { id: down[0].id, to: down[0].desired } : null;
}

/**
 * What the platform's "move" cannot do: lots that only swap or rotate numbers among themselves while other lots sit
 * between them (24 -> 169 -> 30 -> 151 -> 24 with strangers at 25..168). A plain save of one number refuses while another
 * lot holds it, so the way through is: a lot whose wanted number is free takes it; when everything left waits for each
 * other (a cycle), one of them steps out to a free parking number, which opens the cycle, and goes back last.
 * Returns the next single-number save, or null when nothing (more) can be done this way - a lot whose wanted number is
 * held by something that is not part of this run stays as it is (the ordinary save reports it).
 */
export function nextDirect(mine: Placed[], others: number[], parkedFrom: number): { id: string; to: number } | null {
  const off = mine.filter((l) => l.current !== l.desired);
  if (!off.length) return null;
  const occupied = new Set<number>([...mine.map((l) => l.current), ...others]);
  const free = off.find((l) => !occupied.has(l.desired));
  if (free) return { id: free.id, to: free.desired };
  // everything left waits for a number someone holds: is one of them on a cycle of lots of this run?
  const holder = new Map(mine.map((l) => [l.current, l]));
  for (const start of off) {
    let at = start;
    for (let step = 0; step <= off.length; step++) {
      const next = holder.get(at.desired);
      if (!next || next.current === next.desired) break; // held by a lot that is not waiting, or by a stranger: no cycle through here
      if (next === start) {
        let parked = parkedFrom;
        while (occupied.has(parked)) parked++;
        return { id: start.id, to: parked };
      }
      at = next;
    }
  }
  return null;
}
