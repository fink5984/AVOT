import "server-only";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import type { UserPrincipal } from "../auth/principal";
import { getCatalogForUser } from "./catalogs";
import { assertCatalogOrderNotPublished } from "./publish-lock";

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
