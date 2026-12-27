/** A lot dragged to the number `to`: the lots between its old and new place shift by one (the same rule the server and the platform apply). */
export function applyMove<T extends { id: string; lotNumber: number }>(lots: T[], id: string, to: number): T[] {
  const lot = lots.find((l) => l.id === id);
  if (!lot || lot.lotNumber === to) return lots;
  const from = lot.lotNumber;
  return lots.map((l) => {
    if (l.id === id) return { ...l, lotNumber: to };
    if (to < from && l.lotNumber >= to && l.lotNumber < from) return { ...l, lotNumber: l.lotNumber + 1 };
    if (to > from && l.lotNumber > from && l.lotNumber <= to) return { ...l, lotNumber: l.lotNumber - 1 };
    return l;
  });
}

/**
 * Several lots moved together: they take the places `to`, `to`+1, ... in the order they have now, and every other lot keeps
 * its order and closes up around them. `to` is the number the first of them ends at (a number past the last place that
 * still fits them all is the end). Works on the numbers the lots hold, so a catalog whose numbers are not 1..n gets
 * back exactly the numbers it already used. Returns the new number of every lot that changed.
 */
export function applyBlockMove<T extends { id: string; lotNumber: number }>(lots: T[], ids: string[], to: number): Map<string, number> {
  const sorted = [...lots].sort((a, b) => a.lotNumber - b.lotNumber);
  const chosen = new Set(ids);
  const block = sorted.filter((l) => chosen.has(l.id));
  const rest = sorted.filter((l) => !chosen.has(l.id));
  const numbers = sorted.map((l) => l.lotNumber);
  const at = Math.min(Math.max(0, numbers.filter((n) => n < to).length), rest.length);
  const order = [...rest.slice(0, at), ...block, ...rest.slice(at)];
  const out = new Map<string, number>();
  order.forEach((l, i) => {
    if (numbers[i] !== l.lotNumber) out.set(l.id, numbers[i]!);
  });
  return out;
}
