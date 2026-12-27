import "server-only";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import type { UserPrincipal } from "../auth/principal";
import { getCatalogForUser } from "./catalogs";
import { assertCatalogOrderNotPublished } from "./publish-lock";
import { applyBlockMove } from "@/lib/lot-order";

/*
 * A lot dragged to another place in the catalog: it takes that number and the lots between shift by one, exactly as the
 * platform's own move does. One transaction under the catalog's lock, so two people (or two quick drops) never mix their
 * changes; `expectedNumber` is the number the screen saw, so a screen that is out of date is refused, not obeyed.
 */
export async function moveLotInCatalog(user: UserPrincipal, catalogId: string, lotId: string, toNumber: number, expectedNumber: number) {
  const catalog = await getCatalogForUser(user, catalogId);
  if (catalog.status === "ARCHIVED" || catalog.saleFinishedAt) throw new AppError("CONFLICT", "הקטלוג סגור: אי אפשר לשנות את סדר הלוטים");
  await assertCatalogOrderNotPublished(user, catalogId);

  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Catalog" WHERE id = ${catalogId}::uuid FOR UPDATE`;
    const lot = await tx.lot.findFirst({ where: { id: lotId, catalogId, organizationId: user.organizationId, mergedIntoLotId: null }, select: { id: true, lotNumber: true, title: true } });
    if (!lot) throw notFound("הפריט");
    if (lot.lotNumber !== expectedNumber) throw new AppError("CONFLICT", "סדר הלוטים השתנה בינתיים. המסך יתרענן.", { code: "ORDER_CHANGED" });
    const top = await tx.lot.aggregate({ where: { catalogId, mergedIntoLotId: null }, _max: { lotNumber: true } });
    const to = Math.min(Math.max(1, toNumber), top._max.lotNumber ?? 1);
    const from = lot.lotNumber;
    if (to === from) return { from, to, shifted: 0 };

    // the unique (catalog, number) rule is checked row by row: everything involved leaves the range first
    const low = Math.min(from, to);
    const high = Math.max(from, to);
    const step = to < from ? 1 : -1;
    const lifted = await tx.$executeRaw`UPDATE "Lot" SET "lotNumber" = "lotNumber" + 100000000 WHERE "catalogId" = ${catalogId}::uuid AND "mergedIntoLotId" IS NULL AND "lotNumber" BETWEEN ${low} AND ${high}`;
    await tx.$executeRaw`UPDATE "Lot" SET "lotNumber" = CASE WHEN id = ${lotId}::uuid THEN ${to} ELSE "lotNumber" - 100000000 + ${step} END WHERE "catalogId" = ${catalogId}::uuid AND "mergedIntoLotId" IS NULL AND "lotNumber" BETWEEN ${low + 100000000} AND ${high + 100000000}`;
    return { from, to, shifted: Number(lifted) - 1 };
  });

  if (result.from !== result.to) await audit(user, { action: "lot.order_changed", entityType: "lot", entityId: lotId, lotId, data: { catalogId, from: result.from, to: result.to, shifted: result.shifted } });
  return result;
}

/**
 * Several lots moved to one place together: the chosen lots take the places `toNumber`, `toNumber`+1, ... in the order they
 * have now, and every other lot keeps its order. One transaction under the catalog's lock, so it is all or nothing.
 * `expected` is the number each lot had on the screen: a screen that is out of date is refused, not obeyed.
 */
export async function moveLotsInCatalog(user: UserPrincipal, catalogId: string, expected: { lotId: string; number: number }[], toNumber: number) {
  const catalog = await getCatalogForUser(user, catalogId);
  if (catalog.status === "ARCHIVED" || catalog.saleFinishedAt) throw new AppError("CONFLICT", "הקטלוג סגור: אי אפשר לשנות את סדר הלוטים");
  await assertCatalogOrderNotPublished(user, catalogId);
  const ids = [...new Set(expected.map((e) => e.lotId))];
  if (!ids.length) throw new AppError("VALIDATION", "לא נבחרו פריטים");

  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Catalog" WHERE id = ${catalogId}::uuid FOR UPDATE`;
    const lots = await tx.lot.findMany({ where: { catalogId, organizationId: user.organizationId, mergedIntoLotId: null }, select: { id: true, lotNumber: true } });
    const byId = new Map(lots.map((l) => [l.id, l]));
    for (const e of expected) {
      const lot = byId.get(e.lotId);
      if (!lot) throw notFound("הפריט");
      if (lot.lotNumber !== e.number) throw new AppError("CONFLICT", "סדר הלוטים השתנה בינתיים. המסך יתרענן.", { code: "ORDER_CHANGED" });
    }
    const changes = applyBlockMove(lots, ids, toNumber);
    if (!changes.size) return { moved: 0, changed: 0, first: 0 };
    const changedIds = [...changes.keys()];
    // the unique (catalog, number) rule is checked row by row: everything that changes leaves its number first
    await tx.$executeRaw`UPDATE "Lot" SET "lotNumber" = "lotNumber" + 100000000 WHERE "catalogId" = ${catalogId}::uuid AND id = ANY(${changedIds}::uuid[])`;
    await tx.$executeRaw`UPDATE "Lot" l SET "lotNumber" = v.n FROM unnest(${changedIds}::uuid[], ${changedIds.map((id) => changes.get(id)!)}::int[]) AS v(id, n) WHERE l.id = v.id`;
    const first = Math.min(...ids.map((id) => changes.get(id) ?? byId.get(id)!.lotNumber));
    return { moved: ids.length, changed: changedIds.length, first };
  });

  if (result.changed) await audit(user, { action: "lot.order_changed", entityType: "lot", entityId: ids[0]!, lotId: ids[0]!, data: { catalogId, lotIds: ids, to: result.first, shifted: result.changed - result.moved } });
  return result;
}
