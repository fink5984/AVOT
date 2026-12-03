import "server-only";
import { Prisma, type ItemValuation } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { guardEstimate, type Comparable, type Estimate } from "../ai/valuation";
import { setStartingPrice } from "./lot-pricing";

/*
 * Price estimates: a recommendation of the AI, kept as history (a new row each time) and never changing a price by
 * itself. The starting price stays the lot's own, set by a person; "adopt" writes it through the ordinary price service.
 */

export async function saveValuation(
  tx: Tx,
  a: { organizationId: string; itemId?: string | null; lotId?: string | null; runId?: string | null; source: "AI" | "BACKFILL" | "LOT"; estimate: Estimate; comparables: Comparable[]; contentHash?: string | null; createdById?: string | null },
) {
  const e = a.estimate;
  const d = (n: number | null) => (n === null ? null : new Prisma.Decimal(n));
  return tx.itemValuation.create({
    data: {
      organizationId: a.organizationId,
      inventoryItemId: a.itemId ?? null,
      lotId: a.lotId ?? null,
      runId: a.runId ?? null,
      source: a.source,
      status: e.status,
      currency: e.currency,
      low: d(e.low),
      high: d(e.high),
      mid: d(e.mid),
      opening: d(e.opening),
      confidence: e.confidence,
      rationale: e.rationale,
      warning: e.warning,
      factorsUp: asJson(e.factorsUp),
      factorsDown: asJson(e.factorsDown),
      comparables: asJson(a.comparables),
      contentHash: a.contentHash ?? null,
      createdById: a.createdById ?? null,
    },
  });
}

const n = (d: Prisma.Decimal | null) => (d === null ? null : Number(d));

export function valuationDto(v: ItemValuation, stale: string | null = null) {
  const comparables = (v.comparables as unknown as Comparable[] | null) ?? [];
  return {
    id: v.id,
    source: v.source,
    status: v.status as "OK" | "INSUFFICIENT",
    currency: v.currency,
    low: n(v.low),
    high: n(v.high),
    mid: n(v.mid),
    opening: n(v.opening),
    confidence: v.confidence,
    rationale: v.rationale,
    warning: v.warning,
    factorsUp: (v.factorsUp as string[] | null) ?? [],
    factorsDown: (v.factorsDown as string[] | null) ?? [],
    comparables,
    sourcesCount: comparables.length,
    stale,
    createdAt: v.createdAt.toISOString(),
  };
}
export type ValuationDto = ReturnType<typeof valuationDto>;

export async function latestItemValuation(organizationId: string, itemId: string) {
  const [v, state] = await Promise.all([
    db.itemValuation.findFirst({ where: { organizationId, inventoryItemId: itemId, lotId: null }, orderBy: { createdAt: "desc" } }),
    db.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { valuationStale: true } }),
  ]);
  return v ? valuationDto(v, state?.valuationStale ?? null) : null;
}

/** What the lot screen shows next to the starting price: the lot's own estimate, else the book's. */
export async function lotValuation(user: UserPrincipal, lotId: string) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, include: { catalog: { select: { auctionHouseId: true } }, members: { where: { removedAt: null }, select: { inventoryItemId: true } } } });
  if (!lot) throw notFound("הפריט בקטלוג");
  assertHouse(user, lot.catalog.auctionHouseId);
  const combined = lot.members.length > 1;
  const own = await db.itemValuation.findFirst({ where: { lotId }, orderBy: { createdAt: "desc" } });
  const books = lot.members.length ? lot.members.map((m) => m.inventoryItemId) : [lot.inventoryItemId];
  return {
    combined,
    startingPrice: lot.startingPrice === null ? null : lot.startingPrice.toFixed(2),
    priceVersion: lot.priceVersion,
    // an estimate made for an earlier composition of the lot is not shown as current
    lot: own ? valuationDto(own, own.contentHash !== compositionHash(lot.compositionVersion) ? "הרכב הלוט השתנה מאז ההערכה" : null) : null,
    book: combined ? null : await latestItemValuation(user.organizationId, books[0]!),
    books: combined ? await Promise.all(books.map(async (id) => ({ itemId: id, valuation: await latestItemValuation(user.organizationId, id) }))) : [],
  };
}

export const compositionHash = (version: number) => `composition-${version}`;

/** A person adopts the recommended starting price: an ordinary price change (recorded, with the version check). */
export async function adoptRecommendedPrice(user: UserPrincipal, lotId: string, valuationId: string, expectedVersion: number) {
  const v = await db.itemValuation.findFirst({ where: { id: valuationId, organizationId: user.organizationId } });
  if (!v) throw notFound("ההערכה");
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, include: { members: { where: { removedAt: null }, select: { inventoryItemId: true } } } });
  if (!lot) throw notFound("הפריט בקטלוג");
  const books = lot.members.length ? lot.members.map((m) => m.inventoryItemId) : [lot.inventoryItemId];
  const belongs = v.lotId === lotId || (!v.lotId && books.length === 1 && v.inventoryItemId === books[0]);
  if (!belongs) throw new AppError("VALIDATION", "ההערכה אינה של הפריט הזה");
  if (v.opening === null) throw new AppError("CONFLICT", "אין בהערכה הזו המלצה למחיר פתיחה");
  if (v.currency !== "USD") throw new AppError("CONFLICT", "מחיר הפתיחה בקטלוג הוא בדולרים, וההערכה במטבע אחר");
  const r = await setStartingPrice(user, lotId, { price: v.opening.toFixed(2), expectedVersion, note: "אומץ מהמלצת ה-AI" });
  await audit(user, { action: "valuation.adopted", entityType: "lot", entityId: lotId, lotId, data: { valuationId, price: v.opening.toFixed(2) } });
  return r;
}

/**
 * A focused estimate of a combined lot from the books' existing comparables: no model call and no web search. It is NOT
 * the sum of the books: it is the range of the strongest book up to the sum of the estimates, with low confidence and
 * the explanation.
 */
export async function estimateCombinedLot(user: UserPrincipal, lotId: string) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, include: { catalog: { select: { auctionHouseId: true } }, members: { where: { removedAt: null }, orderBy: { sortOrder: "asc" }, select: { inventoryItemId: true } } } });
  if (!lot) throw notFound("הפריט בקטלוג");
  assertHouse(user, lot.catalog.auctionHouseId);
  if (lot.members.length < 2) throw new AppError("VALIDATION", "הערכה משולבת מיועדת ללוט של כמה ספרים");
  const values = await Promise.all(lot.members.map((m) => db.itemValuation.findFirst({ where: { inventoryItemId: m.inventoryItemId, lotId: null }, orderBy: { createdAt: "desc" } })));
  const ok = values.filter((v): v is ItemValuation => !!v && v.status === "OK" && v.low !== null && v.high !== null);
  const currency = ok[0]?.currency ?? "USD";
  const same = ok.filter((v) => v.currency === currency);
  const comparables = values.flatMap((v, i) => ((v?.comparables as unknown as Comparable[] | null) ?? []).map((c) => ({ ...c, id: `b${i + 1}-${c.id}` })));
  let estimate: Estimate;
  if (!same.length) {
    estimate = guardEstimate(null, [], currency);
  } else {
    const lows = same.map((v) => Number(v.low));
    const highs = same.map((v) => Number(v.high));
    // a bundle sells for less than its parts: at least the strongest book, at most 85% of the sum
    const low = Math.max(...lows);
    const high = Math.max(Math.max(...highs), Math.round(highs.reduce((a, b) => a + b, 0) * 0.85));
    estimate = {
      status: "OK",
      currency,
      usableSales: 0,
      low,
      high,
      mid: Math.round((low + high) / 2),
      opening: low,
      confidence: "low",
      rationale: `הערכה לקבוצה מתוך ההערכות של ${same.length} מתוך ${lot.members.length} הספרים: הרף התחתון הוא הספר החזק ביותר, והעליון הוא עד 85% מסכום ההערכות (קבוצה נמכרת בדרך כלל בפחות מסכום חלקיה).`,
      warning: same.length < lot.members.length ? "לחלק מהספרים בלוט אין הערכה: הלוט עשוי להיות שווה יותר." : "הערכה חישובית ללוט משולב: מומלץ לבדוק מכירות של קבוצות דומות.",
      factorsUp: [],
      factorsDown: [],
    };
  }
  const row = await saveValuation(db, { organizationId: user.organizationId, lotId, source: "LOT", estimate, comparables, contentHash: compositionHash(lot.compositionVersion), createdById: user.userId });
  await audit(user, { action: "valuation.lot_estimated", entityType: "lot", entityId: lotId, lotId, data: { status: estimate.status, books: lot.members.length } });
  return valuationDto(row);
}
