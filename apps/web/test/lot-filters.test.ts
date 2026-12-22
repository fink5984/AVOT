import { describe, expect, it } from "vitest";
import { matchesLotFilters, type FilterableLot } from "@/lib/lot-filters";

const lot = (over: Partial<FilterableLot> = {}): FilterableLot => ({
  lotNumber: 5,
  author: null,
  commercialStatus: "ASSIGNED",
  openNotes: 0,
  photoCount: 3,
  startingPrice: "100.00",
  bookCount: 1,
  hidden: false,
  consignorId: "c1",
  locationLabel: "ראשי · מדף 1",
  review: { status: "APPROVED" },
  bibliography: { author: "רבי משה סופר", printPlace: "פרשבורג", printYear: "תר״ח" },
  books: [{ locationLabel: "ראשי · מדף 1", ai: { aiStatus: "COMPLETED" } }],
  itemTypes: ["PRINTED_BOOK"],
  categoryIds: ["k1"],
  ...over,
});

describe("the catalog's extended filter", () => {
  it("no filter shows everything", () => expect(matchesLotFilters(lot(), {})).toBe(true));
  it("several values of a group: any of them; groups: all of them", () => {
    expect(matchesLotFilters(lot(), { rev: "IN_REVIEW,APPROVED" })).toBe(true);
    expect(matchesLotFilters(lot(), { rev: "IN_REVIEW,PENDING_REVIEW" })).toBe(false);
    expect(matchesLotFilters(lot(), { rev: "APPROVED", comm: "SOLD" })).toBe(false);
    expect(matchesLotFilters(lot(), { rev: "APPROVED", comm: "SOLD,ASSIGNED" })).toBe(true);
  });
  it("AI status looks at any book of the lot, category and kind at any of its books", () => {
    const combined = lot({ bookCount: 2, books: [{ locationLabel: null, ai: { aiStatus: "NOT_RUN" } }, { locationLabel: null, ai: { aiStatus: "FAILED" } }], itemTypes: ["PRINTED_BOOK", "MANUSCRIPT"], categoryIds: ["k1", "k2"] });
    expect(matchesLotFilters(combined, { ai: "FAILED" })).toBe(true);
    expect(matchesLotFilters(combined, { ai: "COMPLETED" })).toBe(false);
    expect(matchesLotFilters(combined, { type: "MANUSCRIPT" })).toBe(true);
    expect(matchesLotFilters(combined, { cats: "k2,k9" })).toBe(true);
    expect(matchesLotFilters(combined, { cats: "k9" })).toBe(false);
    expect(matchesLotFilters(combined, { kind: "combined" })).toBe(true);
    expect(matchesLotFilters(combined, { kind: "single" })).toBe(false);
  });
  it("notes, photos, price, hidden, consignor", () => {
    expect(matchesLotFilters(lot({ openNotes: 2 }), { notes: "open" })).toBe(true);
    expect(matchesLotFilters(lot({ openNotes: 2 }), { notes: "none" })).toBe(false);
    expect(matchesLotFilters(lot({ photoCount: 0 }), { photos: "yes" })).toBe(false);
    expect(matchesLotFilters(lot({ photoCount: 0 }), { photos: "no" })).toBe(true);
    expect(matchesLotFilters(lot({ startingPrice: null }), { price: "without" })).toBe(true);
    expect(matchesLotFilters(lot({ startingPrice: null }), { price: "with" })).toBe(false);
    expect(matchesLotFilters(lot({ hidden: true }), { hidden: "yes" })).toBe(true);
    expect(matchesLotFilters(lot({ hidden: true }), { hidden: "no" })).toBe(false);
    expect(matchesLotFilters(lot(), { consignors: "c2,c3" })).toBe(false);
    expect(matchesLotFilters(lot(), { consignors: "c2,c1" })).toBe(true);
  });
  it("a book with no place in the warehouse; the number range; the bibliography words", () => {
    expect(matchesLotFilters(lot(), { noloc: "1" })).toBe(false);
    expect(matchesLotFilters(lot({ locationLabel: null, books: [{ locationLabel: null, ai: { aiStatus: "NOT_RUN" } }] }), { noloc: "1" })).toBe(true);
    expect(matchesLotFilters(lot({ lotNumber: 5 }), { numFrom: "6" })).toBe(false);
    expect(matchesLotFilters(lot({ lotNumber: 5 }), { numFrom: "5", numTo: "5" })).toBe(true);
    expect(matchesLotFilters(lot({ lotNumber: 9 }), { numTo: "8" })).toBe(false);
    expect(matchesLotFilters(lot(), { author: "משה" })).toBe(true);
    expect(matchesLotFilters(lot(), { author: "סופר משה" })).toBe(true);
    expect(matchesLotFilters(lot(), { place: "וינה" })).toBe(false);
    expect(matchesLotFilters(lot(), { year: "תר״ח" })).toBe(true);
  });
});
