import "server-only";
import { z } from "zod";
import { db, type Tx } from "../db";
import { audit } from "../audit";
import { changeStatus } from "./item-status";
import { approveByConsignor } from "./item-review";
import { AppError } from "../errors";
import { asJson } from "../json";
import type { PortalPrincipal } from "../auth/principal";
import { isConsignorManaged } from "./catalog-ownership";
import { photoReadiness } from "./photo-readiness";
import { OPEN, ownBook } from "./consignor-scope";
import { updateItem } from "./inventory";
import { changedFields, normalizeText, officialOf, readSegments, sameDescription, sameHeadline, textInputSchema, type CatalogText } from "./consignor-text";

export const finalizeSchema = textInputSchema.extend({
  /** the draft revision the page works on; null = no draft was saved (the consignor approves the text as it is) */
  revision: z.number().int().min(1).nullable(),
  /** the official text the page is showing: approving text over an official text the consignor never saw is refused */
  seen: z.object({ headline: z.string().nullable(), description: z.string().nullable(), format: z.array(z.any()).nullable() }),
  /** the official text changed since the draft was started and the consignor looked at the current one: overwrite it */
  overrideOfficial: z.boolean().optional(),
});

/**
 * "אישור סופי" (ניהול עצמאי): the consignor's own approval of the catalog text - no request, nobody from the staff. One
 * transaction does it all: the latest text is written to the official text (updateItem: details version, version history,
 * the ordinary lot follows by the usual sync rules, audit), the details are marked approved in the consignor's name
 * (version "אושרה"), the draft is closed and any older open proposal of this book is withdrawn. It refuses: when the
 * setting is off, for a book of another consignor / organization, an inactive account, photography not complete, an AI
 * action running, a draft changed in another window, and - until the consignor has seen it and said so - an official
 * text that changed since the draft started (an editor or an admin edited it meanwhile).
 */
export async function finalizeBook(p: PortalPrincipal, itemId: string, input: z.infer<typeof finalizeSchema>) {
  const text = normalizeText(input);
  const item = await ownBook(p, itemId);
  const account = await db.user.findFirst({ where: { id: p.userId, organizationId: p.organizationId, consignorId: p.consignorId, role: "CONSIGNOR", status: "ACTIVE" }, select: { id: true } });
  if (!account) throw new AppError("FORBIDDEN", "החשבון אינו פעיל");
  if (!(await isConsignorManaged(p.organizationId, p.consignorId))) throw new AppError("FORBIDDEN", "ניהול עצמאי של תוכן קטלוגי אינו מופעל עבורכם. אפשר לשלוח שינויים לאישור צוות אבות.", { code: "NOT_SELF_MANAGED" });
  if (item.aiStatus === "QUEUED" || item.aiStatus === "RUNNING") throw new AppError("CONFLICT", "מתבצעת פעולת AI על הספר. אפשר לאשר אחרי שתסתיים.", { code: "AI_ACTIVE" });
  const gate = await photoReadiness(item.id, db, { action: "approve" });
  if (!gate.ready) throw new AppError("CONFLICT", gate.reason!, { code: gate.code ?? "PHOTOGRAPHY_NOT_COMPLETE" });

  const official = officialOf(item);
  const seen: CatalogText = { headline: input.seen.headline, description: input.seen.description, format: readSegments(input.seen.format) };
  if (!sameHeadline(seen.headline, official.headline) || !sameDescription(seen, official)) {
    throw new AppError("CONFLICT", "הנוסח הרשמי של הספר עודכן בזמן שעבדתם. רעננו את הדף ובדקו את הנוסח העדכני לפני האישור.", { code: "OFFICIAL_CHANGED" });
  }
  const draft = await db.consignorEditDraft.findUnique({ where: { inventoryItemId_consignorId: { inventoryItemId: item.id, consignorId: p.consignorId } } });
  if ((draft?.revision ?? null) !== input.revision) throw new AppError("CONFLICT", "הטיוטה עודכנה בינתיים בחלון אחר או על ידי משתמש אחר של המפקיד. רעננו את הדף.", { code: "STALE_DRAFT" });
  if (draft) {
    const base: CatalogText = { headline: draft.baseHeadline, description: draft.baseDescription, format: readSegments(draft.baseFormat) };
    // the official text is not the one the draft was started from: an explicit, informed overwrite is required
    if ((!sameHeadline(base.headline, official.headline) || !sameDescription(base, official)) && !input.overrideOfficial) {
      throw new AppError("CONFLICT", "הנוסח הרשמי של הספר השתנה מאז שהתחלתם לערוך. בדקו את ההשוואה ואשרו במפורש שברצונכם לדרוס אותו.", { code: "OFFICIAL_CHANGED_SINCE_DRAFT" });
    }
  }

  const patch: Parameters<typeof updateItem>[2] = { catalogHeadline: text.headline, catalogDescription: text.description, textFormat: { catalogDescription: text.format ?? null } };
  const saved = await updateItem(p, item.id, patch, {
    expectedVersion: item.detailsVersion,
    source: "consignor",
    selfApprove: { reason: "אושר סופית על ידי המפקיד" },
    auditData: { selfApproved: true, consignorId: p.consignorId },
    inTx: async (tx) => {
      // with the book locked: everything that was checked above is true now, too
      if (!(await isConsignorManaged(p.organizationId, p.consignorId, tx))) throw new AppError("FORBIDDEN", "ניהול עצמאי של תוכן קטלוגי אינו מופעל עבורכם.", { code: "NOT_SELF_MANAGED" });
      const stillActive = await tx.user.count({ where: { id: p.userId, status: "ACTIVE" } });
      if (!stillActive) throw new AppError("FORBIDDEN", "החשבון אינו פעיל");
      const d = await tx.consignorEditDraft.findUnique({ where: { inventoryItemId_consignorId: { inventoryItemId: item.id, consignorId: p.consignorId } } });
      if ((d?.revision ?? null) !== input.revision) throw new AppError("CONFLICT", "הטיוטה עודכנה בינתיים בחלון אחר. רעננו את הדף.", { code: "STALE_DRAFT" });
      if (d) await tx.consignorEditDraft.delete({ where: { id: d.id } });
      // a proposal this consignor sent earlier (before the setting was on) is superseded by the final text
      const open = await tx.consignorChangeRequest.findMany({ where: { inventoryItemId: item.id, consignorId: p.consignorId, status: { in: [...OPEN] } }, select: { id: true } });
      for (const r of open) {
        await tx.consignorChangeRequest.update({ where: { id: r.id }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: p.userId } });
        await tx.consignorChangeEvent.create({ data: { organizationId: p.organizationId, requestId: r.id, kind: "CANCELLED", userId: p.userId, data: asJson({ reason: "superseded_by_final_approval" }) } });
      }
    },
  });
  return { detailsVersion: saved.detailsVersion, approvedAt: new Date().toISOString() };
}



/**
 * "כל שינוי של המפקיד מחזיר את הספר לבדיקה": when the consignor's text really differs from the official one (a bold-only change
 * included) an APPROVED book goes back to "בבדיקה". Usually updateItem has done it already (a changed text); this covers
 * a formatting-only change. Returns whether this call withdrew the approval.
 */
export async function returnToReview(tx: Tx, p: PortalPrincipal, item: { id: string; reviewStatus: string; approvedAt: Date | null; approvedById: string | null; approvedVersion: number | null }, official: CatalogText, text: CatalogText) {
  const fields = changedFields(official, text);
  if (!fields.length || item.reviewStatus !== "APPROVED") return false;
  await changeStatus(tx, p, item.id, "REVIEW", "IN_REVIEW", { reason: "המפקיד שינה את הכותרת או התיאור: האישור בוטל עד לאישור מחדש", refType: "consignor_draft" });
  await audit(p, { action: "item_review.invalidated", entityType: "inventory", entityId: item.id, inventoryItemId: item.id, data: { fields, via: "portal_draft", previousApprovedById: item.approvedById, previousApprovedAt: item.approvedAt?.toISOString() ?? null, previousApprovedVersion: item.approvedVersion } }, tx);
  return true;
}

async function activeAccount(p: PortalPrincipal) {
  const account = await db.user.findFirst({ where: { id: p.userId, organizationId: p.organizationId, consignorId: p.consignorId, role: "CONSIGNOR", status: "ACTIVE" }, select: { id: true } });
  if (!account) throw new AppError("FORBIDDEN", "החשבון אינו פעיל");
}

export const saveTextSchema = textInputSchema.extend({
  /** the details version the page works on: a save over text the consignor never saw (an editor changed it meanwhile) is refused */
  expectedVersion: z.number().int().min(1),
});

/**
 * The consignor's edit, saved straight into the BOOK (autosave): the book itself changes, so every screen - the editor's page,
 * the lot, the catalog, the consignor's own page - shows the same text at once, through the one path every human edit takes
 * (updateItem: details version, version history with the consignor's name, the ordinary lot follows, audit "via portal").
 * An approved book returns to "בבדיקה" and stays there until somebody - an editor, or the consignor - approves it again.
 * A request the consignor sent earlier (the old flow) is superseded by the edit.
 */
export async function saveBookText(p: PortalPrincipal, itemId: string, input: z.infer<typeof saveTextSchema>) {
  const text = normalizeText(input);
  const item = await ownBook(p, itemId);
  await activeAccount(p);
  if (item.aiStatus === "QUEUED" || item.aiStatus === "RUNNING") throw new AppError("CONFLICT", "מתבצעת פעולת AI על הספר. אפשר לערוך אחרי שתסתיים.", { code: "AI_ACTIVE" });
  const saved = await updateItem(p, item.id, { catalogHeadline: text.headline, catalogDescription: text.description, textFormat: { catalogDescription: text.format ?? null } }, {
    expectedVersion: input.expectedVersion,
    source: "consignor",
    consignorEdit: true,
    auditData: { via: "portal", consignorId: p.consignorId },
    inTx: async (tx) => {
      const open = await tx.consignorChangeRequest.findMany({ where: { inventoryItemId: item.id, consignorId: p.consignorId, status: { in: [...OPEN] } }, select: { id: true } });
      for (const r of open) {
        await tx.consignorChangeRequest.update({ where: { id: r.id }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: p.userId } });
        await tx.consignorChangeEvent.create({ data: { organizationId: p.organizationId, requestId: r.id, kind: "CANCELLED", userId: p.userId, data: asJson({ reason: "superseded_by_direct_edit" }) } });
      }
    },
  });
  // a formatting-only change does not withdraw the approval inside updateItem: do it here (a changed text already did)
  const returned = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${item.id}::uuid FOR UPDATE`;
    const cur = await tx.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, select: { id: true, reviewStatus: true, approvedAt: true, approvedById: true, approvedVersion: true } });
    return returnToReview(tx, p, cur, officialOf(item), text);
  });
  const now = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, select: { reviewStatus: true, detailsVersion: true } });
  return { detailsVersion: saved.detailsVersion, reviewStatus: now.reviewStatus, savedAt: new Date().toISOString(), returnedToReview: returned };
}

export const approveBookSchema = z.object({ expectedVersion: z.number().int().min(1) });

/**
 * "אישור" by the consignor: approves exactly the details the page shows (the version must be the current one), in the
 * consignor's name; photography must be complete and no AI action may run. The editors see who approved and when.
 */
export async function approveBook(p: PortalPrincipal, itemId: string, input: z.infer<typeof approveBookSchema>) {
  const item = await ownBook(p, itemId);
  await activeAccount(p);
  if (item.detailsVersion !== input.expectedVersion) throw new AppError("CONFLICT", "הנוסח עודכן בינתיים. רעננו את הדף ובדקו את הנוסח העדכני לפני האישור.", { code: "STALE_DETAILS" });
  await db.$transaction(async (tx) => {
    const cur = await tx.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, select: { detailsVersion: true } });
    if (cur.detailsVersion !== input.expectedVersion) throw new AppError("CONFLICT", "הנוסח עודכן בינתיים. רעננו את הדף ובדקו את הנוסח העדכני לפני האישור.", { code: "STALE_DETAILS" });
    const open = await tx.consignorChangeRequest.findMany({ where: { inventoryItemId: item.id, consignorId: p.consignorId, status: { in: [...OPEN] } }, select: { id: true } });
    for (const r of open) {
      await tx.consignorChangeRequest.update({ where: { id: r.id }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: p.userId } });
      await tx.consignorChangeEvent.create({ data: { organizationId: p.organizationId, requestId: r.id, kind: "CANCELLED", userId: p.userId, data: asJson({ reason: "superseded_by_approval" }) } });
    }
    await approveByConsignor(tx, p, item.id, { reason: "אושר על ידי המפקיד" });
  });
  return { detailsVersion: item.detailsVersion, approvedAt: new Date().toISOString() };
}
