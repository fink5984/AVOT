import "server-only";
import { db, type Tx } from "../db";
import { AppError } from "../errors";
import { assertBookNotPublished, assertLotNotPublished } from "./publish-lock";

/*
 * "ניהול עצמאי של תוכן קטלוגי": when the setting is on for a consignor, only the consignor (in the portal) and a system
 * ADMIN may change the catalog headline and description of that consignor's books. Everybody else keeps seeing them and
 * keeps every other part of the work (photography, warehouse, printing, the other fields).
 *
 * "On" here always means BOTH the setting AND at least one active portal account of the consignor: with no active
 * account nobody could ever edit or approve the text, so the restriction stops applying by itself (and the service that
 * disables the last account also clears the setting and writes it to the log - see consignor-access.ts).
 *
 * This file is the single guard. Every way of changing the text goes through it for a person who is not an ADMIN: the
 * full edit window, the quick / autosave edit, the lot's own text, the AI addition, applying or cancelling an analysis,
 * a re-analysis, a restore of an older version, approving a consignor's proposal, an import, and a direct API call. The
 * ONLY exceptions are the first automatic analysis after photography and the consignor's own portal actions.
 */

export const CATALOG_MANAGED_MESSAGE = "עריכת התוכן הקטלוגי של ספר זה מנוהלת על ידי המפקיד.";
export const CATALOG_APPROVAL_MANAGED_MESSAGE = "אישור התוכן הקטלוגי של ספר זה מנוהל על ידי המפקיד.";

type Db = Tx | typeof db;

/** Of these consignors, the ones whose catalog content is managed by the consignor right now (setting on + an active account). */
export async function managedConsignorIds(orgId: string, consignorIds: (string | null | undefined)[], tx: Db = db): Promise<Set<string>> {
  const ids = [...new Set(consignorIds.filter((x): x is string => !!x))];
  if (!ids.length) return new Set();
  const rows = await tx.consignor.findMany({
    where: { id: { in: ids }, organizationId: orgId, selfManagedCatalog: true, portalUsers: { some: { role: "CONSIGNOR", status: "ACTIVE", portalReadOnly: false } } },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

export async function isConsignorManaged(orgId: string, consignorId: string | null | undefined, tx: Db = db) {
  return (await managedConsignorIds(orgId, [consignorId], tx)).size > 0;
}

/** Is the catalog content of this BOOK managed by its consignor? */
export async function isBookManaged(orgId: string, itemId: string, tx: Db = db) {
  const item = await tx.inventoryItem.findFirst({ where: { id: itemId, organizationId: orgId }, select: { consignorId: true } });
  return isConsignorManaged(orgId, item?.consignorId, tx);
}

/** Is the shared / own text of this LOT managed by the consignor (every book of a combined lot has the same consignor)? */
export async function isLotManaged(orgId: string, lotId: string, tx: Db = db) {
  const m = await tx.lotMember.findFirst({ where: { lotId, removedAt: null, lot: { organizationId: orgId } }, select: { item: { select: { consignorId: true } } } });
  if (m) return isConsignorManaged(orgId, m.item.consignorId, tx);
  const lot = await tx.lot.findFirst({ where: { id: lotId, organizationId: orgId }, select: { item: { select: { consignorId: true } } } });
  return isConsignorManaged(orgId, lot?.item.consignorId, tx);
}

const refuse = (message = CATALOG_MANAGED_MESSAGE) => new AppError("FORBIDDEN", message, { code: "CATALOG_MANAGED_BY_CONSIGNOR" });

/** Throws unless this person may change the book's catalog headline / description: a system ADMIN, or nobody is restricted. */
export async function assertBookCatalogEditable(user: { role: string; organizationId: string; userId?: string }, itemId: string, tx: Db = db) {
  await assertBookNotPublished(user, itemId, tx);
  if (user.role === "ADMIN") return;
  if (await isBookManaged(user.organizationId, itemId, tx)) throw refuse();
}

export async function assertLotCatalogEditable(user: { role: string; organizationId: string; userId?: string }, lotId: string, tx: Db = db) {
  await assertLotNotPublished(user, lotId, tx);
  if (user.role === "ADMIN") return;
  if (await isLotManaged(user.organizationId, lotId, tx)) throw refuse();
}

export async function assertConsignorCatalogEditable(user: { role: string; organizationId: string }, consignorId: string | null | undefined, tx: Db = db) {
  if (user.role === "ADMIN") return;
  if (await isConsignorManaged(user.organizationId, consignorId, tx)) throw refuse();
}

/** The final approval of the details of a managed book belongs to the consignor (an ADMIN may also approve). */
export async function assertBookApprovalAllowed(user: { role: string; organizationId: string }, itemId: string, tx: Db = db) {
  if (user.role === "ADMIN") return;
  if (await isBookManaged(user.organizationId, itemId, tx)) throw refuse(CATALOG_APPROVAL_MANAGED_MESSAGE);
}
