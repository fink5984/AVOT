import "server-only";
import type { Prisma } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import type { PortalPrincipal } from "../auth/principal";

/** Open proposals of a consignor (waiting for, or in, the staff's hands). */
export const OPEN = ["SUBMITTED", "IN_REVIEW"] as const;

/** A portal account opened for viewing only changes nothing: every write of the portal starts here (the routes refuse it too). */
export function assertPortalMayEdit(p: PortalPrincipal) {
  if (p.portalReadOnly) throw new AppError("FORBIDDEN", "החשבון שלכם הוא לצפייה בלבד, ולכן אי אפשר לערוך או לשנות בו דבר.", { code: "PORTAL_READ_ONLY" });
}

/** The books of a consignor's portal account: from the signed-in account, never from the browser. */
export const bookWhere = (p: PortalPrincipal, extra: Prisma.InventoryItemWhereInput = {}): Prisma.InventoryItemWhereInput => ({
  organizationId: p.organizationId,
  consignorId: p.consignorId,
  deletionRequestedAt: null,
  ...extra,
});

/** The book, if (and only if) it is this consignor's. Locks the row when called inside a transaction that writes. */
export async function ownBook(p: PortalPrincipal, itemId: string, tx: Tx = db, lock = false) {
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) throw notFound("הספר");
  if (lock) await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${itemId}::uuid FOR UPDATE`;
  const item = await tx.inventoryItem.findFirst({ where: bookWhere(p, { id: itemId }) });
  if (!item) throw notFound("הספר");
  return item;
}

