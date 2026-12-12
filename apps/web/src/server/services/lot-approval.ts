import "server-only";
import { requestPriceSuggestion } from "./price-suggestion-request";
import { z } from "zod";
import { db } from "../db";
import { AppError } from "../errors";
import { audit } from "../audit";
import { log } from "../log";
import type { UserPrincipal } from "../auth/principal";
import { getAiSettings } from "../ai/settings";
import { getLotForUser } from "./lots";
import { CATALOG_APPROVAL_MANAGED_MESSAGE, isLotManaged } from "./catalog-ownership";
import { coverOwner, enqueueRender, findDesign, lotDesignFromBook } from "./designs";
import { enqueueJob } from "../jobs/queue";
import { PRIORITY } from "../jobs/lanes";
import { isLotTextApproved, lotTextHash } from "./lot-approval-state";

/* "אישור פרטי הלוט": the approval of a combined lot, after which its own cover is made. Admins, or whoever may approve books. */

export const lotApprovalSchema = z.object({
  approve: z.boolean(),
  /** the hash of what the person saw: a text somebody changed meanwhile is not approved unseen */
  hash: z.string().optional(),
});

/** Why the lot cannot be approved now (null = it can). */
export async function lotApprovalBlock(lotId: string): Promise<string | null> {
  const lot = await db.lot.findUniqueOrThrow({ where: { id: lotId }, include: { members: { where: { removedAt: null }, include: { item: { select: { reviewStatus: true } } } } } });
  if (lot.assignmentStatus !== "ACTIVE") return "השיוך לקטלוג הסתיים";
  if (lot.members.length < 2) return "אישור לוט קיים רק ללוט של כמה ספרים";
  const waiting = lot.members.filter((m) => m.item.reviewStatus !== "APPROVED").length;
  if (waiting) return waiting === 1 ? "יש לאשר קודם את פרטי כל הספרים: ספר אחד עוד לא אושר" : `יש לאשר קודם את פרטי כל הספרים: ${waiting} ספרים עוד לא אושרו`;
  if (!lot.title.trim() || !lot.description?.trim()) return "חסרים כותרת או תיאור קטלוגי ללוט";
  if (lot.descriptionNeedsUpdate) return "התיאור נכתב להרכב קודם של הלוט: יש לעדכן אותו או לאשר שהוא עדיין מתאים";
  return null;
}

export async function setLotApproval(user: UserPrincipal, lotId: string, input: z.infer<typeof lotApprovalSchema>) {
  const lot = await getLotForUser(user, lotId);
  if (user.role !== "ADMIN" && (await isLotManaged(user.organizationId, lotId))) throw new AppError("FORBIDDEN", CATALOG_APPROVAL_MANAGED_MESSAGE);
  if (!input.approve) {
    await db.lot.update({ where: { id: lotId }, data: { textApprovedAt: null, textApprovedById: null, textApprovedHash: null } });
    await audit(user, { action: "lot.approval_cancelled", entityType: "lot", entityId: lotId, lotId, inventoryItemId: lot.inventoryItemId });
    return { approved: false };
  }
  const block = await lotApprovalBlock(lotId);
  if (block) throw new AppError("CONFLICT", block);
  const hash = lotTextHash(lot);
  if (input.hash && input.hash !== hash) throw new AppError("CONFLICT", "פרטי הלוט השתנו בינתיים. רעננו את הדף ובדקו שוב לפני האישור.");
  if (isLotTextApproved(lot)) return { approved: true };
  await db.lot.update({ where: { id: lotId }, data: { textApprovedAt: new Date(), textApprovedById: user.userId, textApprovedHash: hash } });
  await audit(user, { action: "lot.approved", entityType: "lot", entityId: lotId, lotId, inventoryItemId: lot.inventoryItemId });
  await requestPriceSuggestion(user.organizationId, lotId, user.userId, { auto: true });
  // the approval stands even if the cover cannot be started: it can be made from the cover tab
  await makeLotCover(user, lotId, lot.inventoryItemId).catch((err) => log.warn("lot cover not started", { lotId, err }));
  return { approved: true };
}

/**
 * The lot's own cover, from the approved text: composed in the background (services/lot-cover.ts, one text-only AI
 * call). A layout a person arranged is only rendered again.
 */
async function makeLotCover(user: UserPrincipal, lotId: string, itemId: string) {
  const settings = (await getAiSettings(user.organizationId)).pipeline.design;
  if (!settings.enabled) return;
  // a lot that is the book itself shows the book's cover: nothing of its own to make
  if ((await coverOwner(user.organizationId, itemId, lotId)).shared) return;
  const design = (await findDesign(user.organizationId, itemId, lotId)) ?? (await lotDesignFromBook(user.organizationId, itemId, lotId));
  if (!design) return;
  if (design.planSource === "MANUAL") return enqueueRender(user.organizationId, design.id, user.userId);
  await db.itemDesign.update({ where: { id: design.id }, data: { status: "PENDING", error: null, updatedAt: new Date() } });
  await enqueueJob({ organizationId: user.organizationId, type: "DESIGN_RENDER", payload: { designId: design.id, mode: "lot" }, priority: PRIORITY.interactive, createdById: user.userId });
}
