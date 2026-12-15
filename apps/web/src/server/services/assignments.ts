import "server-only";
import { assertMoveAllowed, freshenCatalogs } from "./publish-lock";
import { z } from "zod";
import type { CommercialStatus } from "@avot/shared";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import type { Principal, UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { asJson } from "../json";
import { changeStatus } from "./item-status";
import { getItemOrThrow } from "./inventory";
import { recordPriceEvent } from "./lot-pricing";
import { activeLotOfItem, addFounderMember, memberItemIds, setMembersActive, settleMovedBooks } from "./lot-members";
import { assertPhotosReady } from "./photo-readiness";
import { ITEM_FORMAT_FIELDS, formatToStore, readTextFormat, textFormatSchema, type Segment, type TextFormat } from "@/lib/rich-text";
import { requestLotFinalize } from "./finalize-request";
import { MOVED_REASON } from "./moved-lots";

/*
 * Catalog assignment = a Lot row linking one InventoryItem to one Catalog.
 * The item is never duplicated. By default a book has at most one ACTIVE
 * assignment (also enforced by a partial unique index); ending an assignment
 * keeps the row as history with its commercial outcome.
 */

const optionalText = (max: number) => z.string().trim().max(max).nullish().transform((v) => (v ? v : null));

export const assignSchema = z.object({
  catalogId: z.string().uuid(),
  /** omitted → next free number in the catalog */
  lotNumber: z.number().int().min(1).max(99999).optional(),
  title: optionalText(300),
  shortDescription: optionalText(2000),
  description: optionalText(20000),
  /** formatting of the texts above (a move between catalogs keeps it); kept only while it spells the stored text */
  textFormat: textFormatSchema.optional(),
  /**
   * The book already has an active assignment: end it (with this outcome) and
   * open the new one. Without it the request is refused with 409.
   */
  replaceActive: z.boolean().optional(),
  endOutcome: z.enum(["UNSOLD", "WITHDRAWN"]).optional(),
});
export type AssignInput = z.input<typeof assignSchema>;

function assignedTextFormat(input: { textFormat?: z.infer<typeof textFormatSchema> }, description: string | null, draftDescription?: Segment[] | null) {
  const out: TextFormat = {};
  const d = formatToStore(input.textFormat?.description ?? draftDescription, description);
  if (d) out.description = d;
  return Object.keys(out).length ? asJson(out) : undefined;
}

async function nextLotNumber(tx: Tx, catalogId: string) {
  const agg = await tx.lot.aggregate({ where: { catalogId }, _max: { lotNumber: true, sortOrder: true } });
  return { lotNumber: (agg._max.lotNumber ?? 0) + 1, sortOrder: (agg._max.sortOrder ?? 0) + 1 };
}

/**
 * Item commercial status follows its assignments: active lot (ordinary or combined) → its state; else the latest ended
 * lot the book is still a member of → its outcome; else UNASSIGNED. A lot that was merged into another one no longer
 * counts (its membership was closed when it merged).
 */
export async function syncItemCommercial(tx: Tx, principal: Principal, itemId: string, ref: { reason?: string; refId?: string } = {}) {
  // a sale from the old system hangs on the book itself (no lot): the sales module is the source of truth, a lot sync never undoes it
  const legacy = await tx.purchase.findFirst({ where: { inventoryItemId: itemId, status: "ACTIVE", lotId: null }, select: { id: true } });
  if (legacy) {
    await changeStatus(tx, principal, itemId, "COMMERCIAL", "SOLD", { reason: ref.reason ?? "נמכר במערכת הישנה", refType: "purchase", refId: legacy.id });
    return;
  }
  const active = await activeLotOfItem(itemId, tx);
  const latest =
    active ??
    (
      await tx.lotMember.findFirst({
        // a lot the book moved away from says nothing about it any more: with no other, it is in no catalog
        where: { inventoryItemId: itemId, removedAt: null, lot: { OR: [{ endReason: null }, { NOT: { endReason: { startsWith: MOVED_REASON } } }, { commercialStatus: "SOLD" }] } },
        orderBy: [{ lot: { endedAt: "desc" } }, { lot: { assignedAt: "desc" } }],
        select: { lot: { select: { commercialStatus: true } } },
      })
    )?.lot;
  const to: CommercialStatus = latest?.commercialStatus ?? "UNASSIGNED";
  await changeStatus(tx, principal, itemId, "COMMERCIAL", to, { reason: ref.reason, refType: "lot", refId: ref.refId });
}

/** Ends a lot (ordinary or combined): every one of its books gets the outcome in the same transaction. */
export async function endLotTx(tx: Tx, principal: Principal, lotId: string, outcome: "SOLD" | "UNSOLD" | "WITHDRAWN", reason: string | null) {
  const lot = await tx.lot.update({
    where: { id: lotId },
    data: { assignmentStatus: "ENDED", commercialStatus: outcome, endedAt: new Date(), endReason: reason },
  });
  await setMembersActive(tx, lotId, false);
  // the starting price stays on the ended lot; the event makes the ending visible in the price history
  if (lot.startingPrice) await recordPriceEvent(tx, principal, lot, "ENDED", lot.startingPrice, null, { note: reason, data: { outcome } });
  for (const itemId of await memberItemIds(lotId, tx)) await syncItemCommercial(tx, principal, itemId, { reason: reason ?? undefined, refId: lotId });
  return lot;
}

/** Did the catalog's sale take place? Until then a book that leaves it was not "not sold", only taken out. */
const saleHeld = (c: { saleFinishedAt: Date | null; saleDate: Date | null }) => !!c.saleFinishedAt || (!!c.saleDate && c.saleDate.toISOString().slice(0, 10) < new Date().toISOString().slice(0, 10));

/** Assign an inventory book to a catalog of an auction house. */
export async function assignToCatalog(user: UserPrincipal, itemId: string, input: AssignInput) {
  const item = await getItemOrThrow(user.organizationId, itemId);
  const catalog = await db.catalog.findFirst({ where: { id: input.catalogId, organizationId: user.organizationId }, include: { auctionHouse: true } });
  if (!catalog) throw notFound("הקטלוג");
  assertHouse(user, catalog.auctionHouseId);
  if (catalog.status === "ARCHIVED") throw new AppError("CONFLICT", "הקטלוג בארכיון — לא ניתן לשייך אליו ספרים");
  if (item.physicalStatus === "SHIPPED" || item.commercialStatus === "SOLD") throw new AppError("CONFLICT", "הספר נמכר — לא ניתן לשייך אותו לקטלוג נוסף");

  const was = await db.lotMember.findFirst({ where: { inventoryItemId: itemId, isActive: true, removedAt: null }, select: { lot: { select: { catalogId: true } } } });
  if (was) await freshenCatalogs([catalog.id, was.lot.catalogId]);
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${itemId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "Catalog" WHERE id = ${catalog.id}::uuid FOR UPDATE`;
    // "לא ניתן לשייך את הספר לקטלוג לפני השלמת הצילום": checked with the book locked, for one book and for every book of a bulk assignment
    await assertPhotosReady(itemId, tx, { action: "assign" });
    const activeMember = await tx.lotMember.findFirst({
      where: { inventoryItemId: itemId, isActive: true, removedAt: null },
      include: { lot: { include: { catalog: { include: { auctionHouse: true } } } } },
    });
    const active = activeMember?.lot ?? null;
    if (active) {
      if ((await tx.lotMember.count({ where: { lotId: active.id, removedAt: null } })) > 1) {
        throw new AppError("CONFLICT", `הספר הוא חלק מלוט משולב (פריט ${active.lotNumber}). הסירו אותו מהלוט או פרקו את הלוט לפני שיוך לקטלוג אחר.`);
      }
      if (active.catalogId === catalog.id) throw new AppError("CONFLICT", `הספר כבר משויך לקטלוג זה (פריט ${active.lotNumber})`);
      if (!input.replaceActive) {
        throw new AppError("CONFLICT", `הספר כבר משויך לקטלוג פעיל: ${active.catalog.auctionHouse.name}, קטלוג ${active.catalog.number}, פריט ${active.lotNumber}`, {
          activeLot: { id: active.id, lotNumber: active.lotNumber, catalogNumber: active.catalog.number, house: active.catalog.auctionHouse.name, saleHeld: saleHeld(active.catalog) },
        });
      }
      assertHouse(user, active.catalog.auctionHouseId);
      await assertMoveAllowed(active, catalog);
      if (active.commercialStatus === "SOLD") throw new AppError("CONFLICT", "השיוך הקודם מסומן כנמכר");
      if (active.commercialStatus === "OFFERED") throw new AppError("CONFLICT", "הספר מוצע כעת למכירה — לא ניתן להעביר אותו לקטלוג אחר");
      const openPick = await tx.pickTask.count({ where: { inventoryItemId: itemId, status: { in: ["OPEN", "PICKED", "PACKED"] } } });
      if (openPick) throw new AppError("CONFLICT", "לספר יש משימת ליקוט פעילה — לא ניתן להעביר אותו");
      await endLotTx(tx, user, active.id, input.endOutcome ?? "WITHDRAWN", `הועבר ל${catalog.auctionHouse.name}, קטלוג ${catalog.number}`);
    }
    // the price goes with the book: from the assignment it leaves now, or from the last one that ended without a sale
    const before = await tx.lotMember.findFirst({
      where: { inventoryItemId: itemId, removedAt: null, ...(active ? { lotId: active.id } : { lot: { mergedIntoLotId: null, commercialStatus: { in: ["UNSOLD", "WITHDRAWN"] } } }) },
      orderBy: { addedAt: "desc" },
      include: { lot: { include: { catalog: { select: { number: true } } } } },
    });
    // the price of a lot of several books belongs to the lot, not to one of them
    const carried = before && (await tx.lotMember.count({ where: { lotId: before.lotId, removedAt: null } })) === 1 ? before.lot : null;
    const asked = await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId }, select: { ownerPrice: true, ownerPriceAt: true, ownerPriceById: true } });
    const next = await nextLotNumber(tx, catalog.id);
    const lotNumber = input.lotNumber ?? next.lotNumber;
    const clash = await tx.lot.findUnique({ where: { catalogId_lotNumber: { catalogId: catalog.id, lotNumber } }, select: { title: true } });
    if (clash) throw new AppError("CONFLICT", `פריט מספר ${lotNumber} כבר קיים בקטלוג ${catalog.number} (${clash.title})`);
    const lot = await tx.lot.create({
      data: {
        organizationId: user.organizationId,
        catalogId: catalog.id,
        inventoryItemId: itemId,
        lotNumber,
        sortOrder: next.sortOrder,
        title: input.title ?? item.title,
        subtitle: item.subtitle,
        author: item.author,
        printYear: item.printYear,
        printPlace: item.printPlace,
        // the catalog draft kept on the item (AI or manual) is the starting point of a new assignment
        shortDescription: input.shortDescription ?? item.catalogHeadline ?? null,
        description: input.description ?? item.catalogDescription ?? null,
        textFormat: assignedTextFormat(input, input.description ?? item.catalogDescription ?? null, input.description ? null : readTextFormat(item.textFormat, ITEM_FORMAT_FIELDS).catalogDescription),
        status: item.photoStatus,
        photoCount: item.photoCount,
        requirements: asJson(item.requirements),
        assignedById: user.userId,
        startingPrice: asked.ownerPriceAt ? asked.ownerPrice : (carried?.startingPrice ?? null),
        priceVersion: (asked.ownerPriceAt ? asked.ownerPrice : carried?.startingPrice) ? 1 : 0,
      },
    });
    if (asked.ownerPriceAt) {
      // the price the consignor asked for while the book was in stock: in the history under their name; used once
      if (asked.ownerPrice) await recordPriceEvent(tx, { ...user, userId: asked.ownerPriceById ?? user.userId }, lot, "SET", null, asked.ownerPrice, { note: `המחיר הוגדר לפני השיבוץ (${asked.ownerPriceAt.toISOString().slice(0, 10)})`, data: { source: "consignor" } });
      await tx.inventoryItem.update({ where: { id: itemId }, data: { ownerPrice: null, ownerPriceAt: null, ownerPriceById: null, ownerPriceVersion: { increment: 1 } } });
    } else if (carried?.startingPrice) await recordPriceEvent(tx, user, lot, "SET", null, carried.startingPrice, { note: `המחיר עבר עם הספר מקטלוג ${carried.catalog.number}`, data: { fromLotId: carried.id } });
    const fromDraft = !input.description && !input.shortDescription && !!(item.catalogDescription || item.catalogHeadline);
    await addFounderMember(tx, lot);
    await tx.lotDescriptionVersion.create({
      data: {
        lotId: lot.id,
        version: 1,
        title: lot.title,
        shortDescription: lot.shortDescription,
        description: lot.description,
        source: fromDraft && item.catalogDescriptionSource ? item.catalogDescriptionSource : "MANUAL",
        createdById: user.userId,
      },
    });
    await syncItemCommercial(tx, user, itemId, { reason: `שויך ל${catalog.auctionHouse.name}, קטלוג ${catalog.number}`, refId: lot.id });
    await audit(
      user,
      {
        action: "lot.assigned",
        entityType: "lot",
        entityId: lot.id,
        lotId: lot.id,
        inventoryItemId: itemId,
        data: { house: catalog.auctionHouse.slug, catalogId: catalog.id, catalogNumber: catalog.number, lotNumber, replaced: active?.id ?? null },
      },
      tx,
    );
    return lot;
  });
  await db.catalog.update({ where: { id: catalog.id }, data: { updatedAt: new Date() } });
  await settleMovedBooks([itemId]);
  await requestLotFinalize(user.organizationId, [itemId], "assigned", user.userId);
  return result;
}

export const commercialSchema = z.object({
  status: z.enum(["ASSIGNED", "OFFERED", "SOLD", "UNSOLD", "WITHDRAWN"]),
  reason: z.string().trim().max(500).nullish(),
});

/**
 * Commercial outcome of one catalog lot. OFFERED / ASSIGNED keep the
 * assignment active; SOLD / UNSOLD / WITHDRAWN end it. SOLD creates a pick task.
 * An ended (unsold) lot can still be marked SOLD — post-sale deals — as long
 * as the book has not been assigned elsewhere since.
 */
export async function setLotCommercialStatus(user: UserPrincipal, lotId: string, input: z.infer<typeof commercialSchema>) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, include: { catalog: true } });
  if (!lot) throw notFound("הפריט");
  assertHouse(user, lot.catalog.auctionHouseId);
  if (lot.mergedIntoLotId) throw new AppError("CONFLICT", "הפריט אוחד ללוט אחר - המצב המסחרי נקבע בלוט המשולב");
  if (lot.commercialStatus === input.status) return lot;
  const updated = await db.$transaction(async (tx) => {
    // one sale unit: the lot and ALL its books change together or not at all
    const itemIds = (await memberItemIds(lot.id, tx)).sort();
    if (itemIds.length) await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ANY(${itemIds}::uuid[]) ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "Lot" WHERE id = ${lot.id}::uuid FOR UPDATE`;
    const current = await tx.lot.findUniqueOrThrow({ where: { id: lot.id } });
    if (current.commercialStatus === input.status) return current;
    if (current.assignmentStatus === "ENDED") {
      for (const itemId of itemIds) {
        const newer = await tx.lotMember.findFirst({ where: { inventoryItemId: itemId, removedAt: null, lotId: { not: lot.id }, lot: { assignedAt: { gt: lot.assignedAt } } } });
        if (newer) throw new AppError("CONFLICT", "הספר שויך מאז לקטלוג אחר — לא ניתן לשנות שיוך היסטורי");
      }
      if (current.commercialStatus === "SOLD") throw new AppError("CONFLICT", "הפריט כבר מסומן כנמכר");
      if (input.status === "ASSIGNED" || input.status === "OFFERED") {
        for (const itemId of itemIds) {
          const other = await activeLotOfItem(itemId, tx);
          if (other && other.id !== lot.id) throw new AppError("CONFLICT", "לספר יש שיוך פעיל אחר");
        }
      }
    }
    let row;
    if (input.status === "SOLD" || input.status === "UNSOLD" || input.status === "WITHDRAWN") {
      row = await endLotTx(tx, user, lot.id, input.status, input.reason ?? null);
      // SOLD no longer creates pick tasks: a sold lot waits until it is RELEASED to picking (see services/sales.ts releasePurchase)
    } else {
      row = await tx.lot.update({ where: { id: lot.id }, data: { commercialStatus: input.status, assignmentStatus: "ACTIVE", endedAt: null, endReason: null } });
      await setMembersActive(tx, lot.id, true);
      for (const itemId of itemIds) await syncItemCommercial(tx, user, itemId, { refId: lot.id });
    }
    await audit(
      user,
      { action: "lot.commercial_status", entityType: "lot", entityId: lot.id, lotId: lot.id, inventoryItemId: lot.inventoryItemId, data: { from: lot.commercialStatus, to: input.status, reason: input.reason ?? null, books: itemIds.length } },
      tx,
    );
    return row;
  });
  return updated;
}
