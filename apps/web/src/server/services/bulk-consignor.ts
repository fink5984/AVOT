import "server-only";
import { db } from "../db";
import { AppError } from "../errors";
import type { UserPrincipal } from "../auth/principal";
import { requireConsignor } from "./consignors";
import { updateItem } from "./inventory";

/*
 * Giving many books to one consignor in one go. Two steps: the preview says, before anything changes, which of the books
 * already belong to somebody else (grouped by who) and which cannot move; the apply changes the rest and reports every
 * book on its own, so one refusal never undoes the others.
 */

export interface BulkConsignorBook {
  id: string;
  inventoryNumber: string;
  title: string;
}
export interface BulkConsignorPreview {
  target: { id: string; name: string };
  total: number;
  /** already the target's */
  same: number;
  /** books that will change hands, grouped by their present consignor (null = none yet) */
  fromOthers: { consignorId: string | null; name: string; books: BulkConsignorBook[] }[];
  /** books without a consignor that will get this one */
  unassigned: BulkConsignorBook[];
  /** books that cannot move, and why */
  blocked: (BulkConsignorBook & { reason: string })[];
}

async function load(user: UserPrincipal, itemIds: string[], consignorId: string) {
  const ids = [...new Set(itemIds)];
  if (!ids.length) throw new AppError("VALIDATION", "לא נבחרו ספרים");
  await requireConsignor(db, user.organizationId, consignorId);
  const target = await db.consignor.findFirstOrThrow({ where: { id: consignorId, organizationId: user.organizationId }, select: { id: true, name: true } });
  const items = await db.inventoryItem.findMany({
    where: { id: { in: ids }, organizationId: user.organizationId },
    select: { id: true, inventoryNumber: true, title: true, consignorId: true, consignor: { select: { name: true } } },
    orderBy: { inventoryNumber: "asc" },
  });
  if (items.length !== ids.length) throw new AppError("NOT_FOUND", "חלק מהספרים לא נמצאו");
  // the combined lot each book sits in, and who else is in it
  const members = await db.lotMember.findMany({ where: { inventoryItemId: { in: ids }, isActive: true, removedAt: null }, select: { inventoryItemId: true, lotId: true, lot: { select: { lotNumber: true, catalog: { select: { number: true } } } } } });
  const lotIds = [...new Set(members.map((m) => m.lotId))];
  const all = lotIds.length ? await db.lotMember.groupBy({ by: ["lotId"], where: { lotId: { in: lotIds }, removedAt: null }, _count: { _all: true } }) : [];
  const size = new Map(all.map((g) => [g.lotId, g._count._all]));
  const chosenIn = new Map<string, number>();
  for (const m of members) chosenIn.set(m.lotId, (chosenIn.get(m.lotId) ?? 0) + 1);
  const lotOf = new Map(members.map((m) => [m.inventoryItemId, m]));
  return { target, items, lotOf, size, chosenIn };
}

export async function previewBulkConsignor(user: UserPrincipal, itemIds: string[], consignorId: string): Promise<BulkConsignorPreview> {
  const { target, items, lotOf, size, chosenIn } = await load(user, itemIds, consignorId);
  const out: BulkConsignorPreview = { target, total: items.length, same: 0, fromOthers: [], unassigned: [], blocked: [] };
  const groups = new Map<string, BulkConsignorPreview["fromOthers"][number]>();
  for (const it of items) {
    const book = { id: it.id, inventoryNumber: it.inventoryNumber, title: it.title };
    if (it.consignorId === consignorId) {
      out.same++;
      continue;
    }
    const m = lotOf.get(it.id);
    // a combined lot moves only together: every book of it has to be in the batch
    if (m && (size.get(m.lotId) ?? 1) > 1 && (chosenIn.get(m.lotId) ?? 0) < (size.get(m.lotId) ?? 1)) {
      out.blocked.push({ ...book, reason: `הספר בלוט משולב (קטלוג ${m.lot.catalog.number}, פריט ${m.lot.lotNumber}): יש לבחור את כל ספרי הלוט, או לפרק אותו` });
      continue;
    }
    if (!it.consignorId) {
      out.unassigned.push(book);
      continue;
    }
    const g = groups.get(it.consignorId) ?? { consignorId: it.consignorId, name: it.consignor?.name ?? "", books: [] };
    g.books.push(book);
    groups.set(it.consignorId, g);
  }
  out.fromOthers = [...groups.values()].sort((a, b) => b.books.length - a.books.length);
  return out;
}

export interface BulkConsignorResult {
  changed: number;
  same: number;
  failed: { id: string; inventoryNumber: string; message: string }[];
}

export async function applyBulkConsignor(user: UserPrincipal, itemIds: string[], consignorId: string): Promise<BulkConsignorResult> {
  const { items, lotOf, size, chosenIn } = await load(user, itemIds, consignorId);
  const result: BulkConsignorResult = { changed: 0, same: 0, failed: [] };
  for (const it of items) {
    if (it.consignorId === consignorId) {
      result.same++;
      continue;
    }
    const m = lotOf.get(it.id);
    const combined = !!m && (size.get(m.lotId) ?? 1) > 1;
    const wholeLot = combined && (chosenIn.get(m!.lotId) ?? 0) >= (size.get(m!.lotId) ?? 1);
    try {
      if (combined && !wholeLot) throw new AppError("CONFLICT", "הספר בלוט משולב שלא נבחר כולו");
      await updateItem(user, it.id, { consignorId }, { wholeLotMoves: wholeLot });
      result.changed++;
    } catch (err) {
      result.failed.push({ id: it.id, inventoryNumber: it.inventoryNumber, message: err instanceof Error ? err.message : "השיוך נכשל" });
    }
  }
  return result;
}
