import "server-only";
import { z } from "zod";
import { db, type Tx } from "../db";
import { AppError, forbidden } from "../errors";
import { audit } from "../audit";
import type { UserPrincipal } from "../auth/principal";
import { canUser } from "../auth/permissions";
import { changeStatus } from "./item-status";
import { getItemOrThrow } from "./inventory";
import { AI_WRITABLE, FIELD_LABEL, type AiWritable } from "../ai/mapper";
import { sameText } from "../ai/text";
import { saveVersion } from "./item-versions-store";
import { assertPhotosReady } from "./photo-readiness";
import { assertBookApprovalAllowed } from "./catalog-ownership";
import { requestFinalize } from "./finalize-request";

/*
 * "מצב פרטי הפריט" - the human review of an item's details. Separate from photo, physical, commercial status and
 * from the AI run state. Transitions go through changeStatus (dimension REVIEW), so each one is an
 * InventoryStatusEvent with the user and the server time.
 *
 *   NOT_STARTED ──AI success──▶ PENDING_REVIEW ──"התחל בדיקה" / first edit──▶ IN_REVIEW ──"סיימתי לבדוק - אשר פרטים"──▶ APPROVED
 *   APPROVED ──material change by a person──▶ IN_REVIEW (the approval is no longer valid)
 *   any ──AI success (first run or approved re-analysis)──▶ PENDING_REVIEW
 *
 * Only the explicit approve request moves an item to APPROVED.
 */

/** The English texts are approved together with the Hebrew: one approval, and a change of either ends it. */
export type EnglishField = "headlineEn" | "descriptionEn";
const ENGLISH_LABEL: Record<EnglishField, string> = { headlineEn: "כותרת באנגלית", descriptionEn: "תיאור באנגלית" };

/** Changes to these fields are "material": they invalidate an approval. */
export const MATERIAL_FIELDS = AI_WRITABLE;

export function changedMaterialFields(before: Record<string, unknown>, patch: Record<string, unknown>): AiWritable[] {
  return MATERIAL_FIELDS.filter((f) => patch[f] !== undefined && (f === "itemType" ? patch[f] !== before[f] : !sameText(patch[f] as string | null, before[f] as string | null)));
}

/**
 * Called inside the transaction of a human edit. A material change of an APPROVED item withdraws the approval
 * (→ IN_REVIEW by the editing user); a material change of an item waiting for review starts the review.
 */
export async function reviewAfterHumanEdit(tx: Tx, user: UserPrincipal, item: { id: string; reviewStatus: string; approvedAt?: Date | null; approvedById?: string | null; approvedVersion?: number | null }, changed: (AiWritable | EnglishField)[]) {
  if (!changed.length) return null;
  if (item.reviewStatus === "APPROVED") {
    await changeStatus(tx, user, item.id, "REVIEW", "IN_REVIEW", { reason: `האישור בוטל: שונו ${changed.map((f) => (f === "headlineEn" || f === "descriptionEn" ? ENGLISH_LABEL[f] : FIELD_LABEL[f])).join(", ")}`, refType: "edit" });
    await audit(user, { action: "item_review.invalidated", entityType: "inventory", entityId: item.id, inventoryItemId: item.id, data: { fields: changed, previousApprovedById: item.approvedById ?? null, previousApprovedAt: item.approvedAt?.toISOString() ?? null, previousApprovedVersion: item.approvedVersion ?? null } }, tx);
    return "invalidated" as const;
  }
  if (item.reviewStatus === "PENDING_REVIEW") {
    await changeStatus(tx, user, item.id, "REVIEW", "IN_REVIEW", { reason: "התחיל לערוך את הפרטים", refType: "edit" });
    await audit(user, { action: "item_review.started", entityType: "inventory", entityId: item.id, inventoryItemId: item.id, data: { auto: true } }, tx);
    return "started" as const;
  }
  return null;
}

/**
 * The one exception to "a material change withdraws the approval": a person who holds the final-approval permission
 * explicitly approved exactly the new values (a consignor's correction they reviewed). The book stays APPROVED, now at
 * the new version, by that person; the previous approval is kept in the status event and the audit entry. The caller
 * (updateItem with opts.reapprove) is reached only after the permission was checked; it is checked again here.
 */
export async function reapproveAfterEdit(
  tx: Tx,
  user: UserPrincipal,
  item: { id: string; approvedVersion: number | null; approvedById: string | null; approvedAt: Date | null },
  newVersion: number,
  changed: AiWritable[],
  ref: { reason: string; refType: string; refId?: string },
) {
  if (!canUser(user, "item.review.approve")) throw forbidden();
  // the same photography rule as the first approval: a book whose photography is not finished is never (re-)approved
  await assertPhotosReady(item.id, tx, { action: "approve" });
  const now = new Date();
  const org = await tx.inventoryItem.update({ where: { id: item.id }, data: { approvedVersion: newVersion, approvedAt: now, approvedById: user.userId, reviewChangedAt: now, reviewChangedById: user.userId } });
  // "גרסאות הספר": the newly approved state, as it is now
  await saveVersion(tx, org, "APPROVED", { userId: user.userId, at: now });
  await requestFinalize(org.organizationId, item.id, "re-approval", user.userId, tx);
  await tx.inventoryStatusEvent.create({
    data: { organizationId: org.organizationId, inventoryItemId: item.id, dimension: "REVIEW", fromStatus: "APPROVED", toStatus: "APPROVED", userId: user.userId, reason: ref.reason, refType: ref.refType, refId: ref.refId ?? null },
  });
  await audit(user, {
    action: "item_review.reapproved",
    entityType: "inventory",
    entityId: item.id,
    inventoryItemId: item.id,
    data: { fields: changed, detailsVersion: newVersion, previousApprovedVersion: item.approvedVersion, previousApprovedById: item.approvedById, previousApprovedAt: item.approvedAt?.toISOString() ?? null, via: ref.refType, refId: ref.refId ?? null },
  }, tx);
  return "reapproved" as const;
}

/**
 * "אישור סופי" by the CONSIGNOR of a book whose catalog content they manage themselves: called inside the same
 * transaction that wrote their final text (updateItem with opts.selfApprove), after the update. It approves exactly the
 * details as they are now, in the name of the consignor's portal user, and keeps the approved state as a version. No
 * request is created and nobody from the staff has to approve. Photography must be complete and no AI action active.
 */
export async function approveByConsignor(tx: Tx, user: UserPrincipal, itemId: string, ref: { reason: string; refId?: string }) {
  await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${itemId}::uuid FOR UPDATE`;
  const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
  if (item.aiStatus === "QUEUED" || item.aiStatus === "RUNNING") throw new AppError("CONFLICT", "ניתוח AI פעיל על הספר. אפשר לאשר אחרי שיסתיים.", { code: "AI_ACTIVE" });
  await assertPhotosReady(itemId, tx, { action: "approve" });
  const now = new Date();
  const was = item.reviewStatus;
  if (was !== "APPROVED") {
    await changeStatus(tx, user, itemId, "REVIEW", "APPROVED", { reason: ref.reason, refType: "consignor_approval", refId: ref.refId });
  } else {
    // an approved book approved again with a new final text: the approval moves to the new version, the old one stays in the history
    await tx.inventoryItem.update({ where: { id: itemId }, data: { approvedAt: now, approvedById: user.userId, reviewChangedAt: now, reviewChangedById: user.userId } });
    await tx.inventoryStatusEvent.create({ data: { organizationId: item.organizationId, inventoryItemId: itemId, dimension: "REVIEW", fromStatus: "APPROVED", toStatus: "APPROVED", userId: user.userId, reason: ref.reason, refType: "consignor_approval", refId: ref.refId ?? null } });
  }
  const approved = await tx.inventoryItem.update({ where: { id: itemId }, data: { approvedVersion: item.detailsVersion } });
  await saveVersion(tx, approved, "APPROVED", { userId: user.userId, at: now, meta: { by: "consignor" } });
  await requestFinalize(approved.organizationId, itemId, "consignor-approval", user.userId, tx);
  await audit(user, { action: "item_review.approved_by_consignor", entityType: "inventory", entityId: itemId, inventoryItemId: itemId, data: { detailsVersion: item.detailsVersion, from: was, via: "portal" } }, tx);
  return "approved_by_consignor" as const;
}

export async function startReview(user: UserPrincipal, itemId: string) {
  await getItemOrThrow(user.organizationId, itemId);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${itemId}::uuid FOR UPDATE`;
    const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId }, select: { reviewStatus: true } });
    if (item.reviewStatus === "IN_REVIEW") return { reviewStatus: "IN_REVIEW" as const };
    const changed = await changeStatus(tx, user, itemId, "REVIEW", "IN_REVIEW", { reason: "התחיל בדיקה אנושית", refType: "review" });
    if (changed) await audit(user, { action: "item_review.started", entityType: "inventory", entityId: itemId, inventoryItemId: itemId, data: { from: item.reviewStatus } }, tx);
    return { reviewStatus: "IN_REVIEW" as const };
  });
}

export const approveSchema = z.object({
  /** the detailsVersion the reviewer saw: details changed since (AI result, another user) cannot be approved unseen */
  detailsVersion: z.number().int().min(0),
});

/** "סיימתי לבדוק - אשר פרטים". Also records, on the latest AI run, which AI values the reviewer changed. */
export async function approveReview(user: UserPrincipal, itemId: string, input: z.infer<typeof approveSchema>) {
  // the final approval is its own permission (item.review.approve): checked here as well as in the route
  if (!canUser(user, "item.review.approve")) throw forbidden();
  await getItemOrThrow(user.organizationId, itemId);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${itemId}::uuid FOR UPDATE`;
    const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
    if (item.detailsVersion !== input.detailsVersion) throw new AppError("CONFLICT", "פרטי הפריט השתנו מאז שנטענו (ניתוח AI או משתמש אחר). רעננו את הדף ובדקו שוב לפני האישור.");
    if (item.aiStatus === "QUEUED" || item.aiStatus === "RUNNING") throw new AppError("CONFLICT", "ניתוח AI פעיל על הפריט. אפשר לאשר אחרי שיסתיים.");
    if (item.reviewStatus === "APPROVED") return { reviewStatus: "APPROVED" as const };
    // a book whose catalog content its consignor manages is approved by the consignor (or a system admin)
    await assertBookApprovalAllowed(user, itemId, tx);
    // the photography rule, inside the transaction with the book locked: photography re-opened a moment ago cannot slip through
    await assertPhotosReady(itemId, tx, { action: "approve" });
    await changeStatus(tx, user, itemId, "REVIEW", "APPROVED", { reason: "סיום בדיקה ואישור", refType: "review" });
    await tx.inventoryItem.update({ where: { id: itemId }, data: { approvedVersion: item.detailsVersion } });
    // "גרסאות הספר": exactly what was approved (values + formatting), so it can be viewed and brought back later
    await saveVersion(tx, item, "APPROVED", { userId: user.userId });
    // the gallery, close-ups and cover are matched to exactly what was approved (a background step: never blocks the approval)
    await requestFinalize(item.organizationId, itemId, "approval", user.userId, tx);

    // provider comparison: how many AI-written values did the person change before approving
    const run = await tx.inventoryAnalysis.findFirst({ where: { inventoryItemId: itemId, status: "COMPLETED", kind: "catalog_ai", restoredAt: null }, orderBy: { finishedAt: "desc" } });
    let outcome: { aiWritten: number; changed: string[]; kept: string[] } | null = null;
    if (run?.applied) {
      const written = ((run.applied as { written?: Partial<Record<AiWritable, string>> }).written ?? {}) as Partial<Record<AiWritable, string>>;
      const changed: string[] = [];
      const kept: string[] = [];
      for (const [f, v] of Object.entries(written) as [AiWritable, string][]) {
        const now = item[f] as string | null;
        (f === "itemType" ? now === v : sameText(now, v)) ? kept.push(f) : changed.push(f);
      }
      outcome = { aiWritten: Object.keys(written).length, changed, kept };
      await tx.inventoryAnalysis.update({ where: { id: run.id }, data: { reviewOutcome: { ...outcome, approvedAt: new Date().toISOString(), approvedById: user.userId } } });
    }
    // the approver was told about open "הערות לבדיקה" and decided: how many were still open is part of the record (never blocks the approval)
    const openNotes = await tx.itemReviewNote.count({ where: { inventoryItemId: itemId, status: "OPEN" } });
    await audit(user, { action: "item_review.approved", entityType: "inventory", entityId: itemId, inventoryItemId: itemId, data: { detailsVersion: item.detailsVersion, openNotes, from: item.reviewStatus, runId: run?.id ?? null, changedAiFields: outcome?.changed ?? [] } }, tx);
    return { reviewStatus: "APPROVED" as const };
  });
}
