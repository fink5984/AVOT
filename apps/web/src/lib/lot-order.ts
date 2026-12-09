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
