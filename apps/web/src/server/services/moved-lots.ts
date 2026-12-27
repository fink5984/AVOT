import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "../db";

/*
 * A book that moved on is shown only where it is now. An ended lot (not sold, or withdrawn) whose books have all been
 * put in a later lot is left out of its old catalog's screens, lists and files. Nothing is changed in the data: the
 * lot keeps its number and the result of that sale. Sold lots, and lots whose books went nowhere, are shown as before.
 */
/**
 * How an ending that was a move begins (assignments and lot-members write it). Such a lot stays left behind even when the
 * new assignment is later removed: the book is then in no catalog, not back in the old one.
 */
export const MOVED_REASON = "הועבר ל";

/**
 * The test of a lot that was left behind by a move, as SQL on a "Lot" row called `alias` (the caller has already
 * limited the row to ended, withdrawn or not sold lots): its books are in it, and each of them was put in a later lot or
 * the ending was a move. Shared by the screens (movedOnLotIds) and by the numbering of the catalog (lot-members), so
 * that what a screen does not show never holds a number.
 */
export function leftBehindSql(alias: string) {
  const l = Prisma.raw(`"${alias}"`);
  return Prisma.sql`(
      EXISTS (SELECT 1 FROM "LotMember" m WHERE m."lotId" = ${l}.id AND m."removedAt" IS NULL)
      AND (${l}."endReason" LIKE ${`${MOVED_REASON}%`} OR NOT EXISTS (
        SELECT 1 FROM "LotMember" m WHERE m."lotId" = ${l}.id AND m."removedAt" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "LotMember" later WHERE later."inventoryItemId" = m."inventoryItemId" AND later."lotId" <> ${l}.id AND later."addedAt" > m."addedAt")))
      AND NOT EXISTS (SELECT 1 FROM "Purchase" p WHERE p."lotId" = ${l}.id)
    )`;
}

export async function movedOnLotIds(scope: { catalogIds: string[] } | { organizationId: string } | { lotIds: string[] }): Promise<string[]> {
  if ("catalogIds" in scope && !scope.catalogIds.length) return [];
  if ("lotIds" in scope && !scope.lotIds.length) return [];
  const within =
    "catalogIds" in scope
      ? Prisma.sql`l."catalogId" = ANY(${scope.catalogIds}::uuid[])`
      : "lotIds" in scope
        ? Prisma.sql`l.id = ANY(${scope.lotIds}::uuid[])`
        : Prisma.sql`l."organizationId" = ${scope.organizationId}::uuid`;
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT l.id FROM "Lot" l
    WHERE ${within} AND l."assignmentStatus" = 'ENDED' AND l."commercialStatus" IN ('UNSOLD', 'WITHDRAWN')
      AND ${leftBehindSql("l")}`;
  return rows.map((r) => r.id);
}

/** where the books of a moved lot are now */
export async function currentLotOf(lotId: string): Promise<string | null> {
  const member = await db.lotMember.findFirst({ where: { lotId, removedAt: null }, orderBy: { sortOrder: "asc" }, select: { inventoryItemId: true } });
  if (!member) return null;
  const latest = await db.lotMember.findFirst({ where: { inventoryItemId: member.inventoryItemId, removedAt: null, lot: { mergedIntoLotId: null } }, orderBy: { addedAt: "desc" }, select: { lotId: true } });
  return latest && latest.lotId !== lotId ? latest.lotId : null;
}
