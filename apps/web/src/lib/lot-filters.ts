import { matchesTokens, parseList } from "./search-text";

/*
 * The extended filter of a catalog's lots ("סינון"): the same window as the inventory's, applied in the browser to the lots
 * the screen already holds. Values have the shape of the inventory's address parameters (see components/list/client-filter.tsx).
 * Several values in a group = any of them; groups = all of them. Pure: unit tested.
 */

/** the part of a lot row the filter reads */
export interface FilterableLot {
  lotNumber: number;
  author: string | null;
  commercialStatus: string;
  openNotes: number;
  photoCount: number;
  startingPrice: string | null;
  bookCount: number;
  hidden: boolean;
  consignorId: string | null;
  locationLabel: string | null;
  review: { status: string };
  bibliography: { author: string | null; printPlace: string | null; printYear: string | null };
  books: { locationLabel: string | null; ai: { aiStatus: string } }[];
  /** the kinds of the lot's books (UNKNOWN left out) */
  itemTypes: string[];
  categoryIds: string[];
}

const any = (sel: string[], have: string[]) => sel.length === 0 || have.some((h) => sel.includes(h));

export function activeFilterCount(v: Record<string, string>): number {
  return Object.values(v).filter(Boolean).length;
}

export function matchesLotFilters(l: FilterableLot, v: Record<string, string>): boolean {
  if (!any(parseList(v.rev), [l.review.status])) return false;
  if (!any(parseList(v.ai), l.books.map((b) => b.ai.aiStatus))) return false;
  if (!any(parseList(v.comm), [l.commercialStatus])) return false;
  if (!any(parseList(v.type), l.itemTypes)) return false;
  if (!any(parseList(v.cats), l.categoryIds)) return false;
  const consignors = parseList(v.consignors);
  if (consignors.length && !(l.consignorId && consignors.includes(l.consignorId))) return false;
  if (v.notes === "open" && l.openNotes === 0) return false;
  if (v.notes === "none" && l.openNotes > 0) return false;
  if (v.photos === "yes" && l.photoCount === 0) return false;
  if (v.photos === "no" && l.photoCount > 0) return false;
  if (v.price === "with" && l.startingPrice === null) return false;
  if (v.price === "without" && l.startingPrice !== null) return false;
  if (v.kind === "single" && l.bookCount > 1) return false;
  if (v.kind === "combined" && l.bookCount < 2) return false;
  if (v.hidden === "yes" && !l.hidden) return false;
  if (v.hidden === "no" && l.hidden) return false;
  if (v.noloc && (l.locationLabel || l.books.some((b) => b.locationLabel))) return false;
  if (v.author && !matchesTokens([l.bibliography.author ?? l.author], v.author)) return false;
  if (v.place && !matchesTokens([l.bibliography.printPlace], v.place)) return false;
  if (v.year && !matchesTokens([l.bibliography.printYear], v.year)) return false;
  const from = Number(v.numFrom);
  const to = Number(v.numTo);
  if (v.numFrom && Number.isFinite(from) && l.lotNumber < from) return false;
  if (v.numTo && Number.isFinite(to) && l.lotNumber > to) return false;
  return true;
}
