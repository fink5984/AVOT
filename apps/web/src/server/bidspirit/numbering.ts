import type { RemoteLot } from "./platform";

/*
 * The platform's item numbers. A lot goes up under its AVOT number; when that number is already held there by
 * something else, it takes the next free one, keeping the catalog's order. AVOT's own numbering is never changed.
 *
 * Exception: an item there that is recognisably the SAME lot (same inventory numbers or title) keeps the number, so the
 * run stops and asks whether to take it over - renumbering would publish the lot twice.
 */

export interface NumberedLot {
  lotId: string;
  lotNumber: number;
  /** the number it already holds there (it was uploaded, or its creation is uncertain); null = not there yet */
  holds: number | null;
  inventoryNumbers: string;
  title: string;
}

const same = (a: unknown, b: string) => !!b && String(a ?? "").trim() === b.trim();

/** the numbers of the lots that are not on the platform yet */
export function assignNumbers(lots: NumberedLot[], remote: RemoteLot[], ours: Set<string>): Map<string, number> {
  const foreign = remote.filter((r) => !ours.has(r.id));
  const taken = new Set([...foreign.map((r) => Number(r.itemIndex)), ...lots.flatMap((l) => (l.holds === null ? [] : [l.holds]))]);
  const out = new Map<string, number>();
  let last = 0;
  for (const lot of [...lots].sort((a, b) => a.lotNumber - b.lotNumber)) {
    if (lot.holds !== null) {
      last = Math.max(last, lot.holds);
      continue;
    }
    const twin = foreign.some((r) => Number(r.itemIndex) === lot.lotNumber && (same(r.fields.internalCatalogNumber, lot.inventoryNumbers) || same(r.fields.mainLangName, lot.title)));
    let n = Math.max(lot.lotNumber, last + 1);
    if (twin) n = lot.lotNumber;
    else while (taken.has(n)) n++;
    out.set(lot.lotId, n);
    taken.add(n);
    last = Math.max(last, n);
  }
  return out;
}
