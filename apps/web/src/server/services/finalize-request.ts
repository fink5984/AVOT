import "server-only";
import { db, type Tx } from "../db";
import { enqueueJob } from "../jobs/queue";
import { requestPriceSuggestionForBook } from "./price-suggestion-request";
import { PRIORITY } from "../jobs/lanes";

/*
 * Asks the Catalog Finalizer (services/finalizer.ts) to look at a book again: after an approval, and when the book's
 * lot is created, changed or its catalog text edited. A book that was only analysed the old way is completed at its
 * next approval (services/approval-completion.ts) - never by a lot change, and never without an approval.
 *
 * Kept apart from the finalizer so approval and lot services depend on nothing heavy.
 */
const APPROVALS = ["approval", "re-approval", "consignor-approval"];

export async function requestFinalize(organizationId: string, itemId: string, reason: string, userId: string | null, tx: Tx = db): Promise<boolean> {
  // an approved text: a price is suggested for the lot the book is in (the price itself is never touched)
  if (APPROVALS.includes(reason)) await requestPriceSuggestionForBook(organizationId, itemId, userId, tx);
  const [state, design] = await Promise.all([
    tx.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { runId: true, designCopy: true } }),
    tx.itemDesign.findFirst({ where: { inventoryItemId: itemId }, select: { id: true } }),
  ]);
  const prepared = !!(state?.runId || state?.designCopy || design);
  if (!prepared) {
    if (!APPROVALS.includes(reason)) return false;
    const analysed = await tx.inventoryAnalysis.findFirst({ where: { inventoryItemId: itemId, kind: "catalog_ai", status: "COMPLETED", restoredAt: null }, select: { id: true } });
    if (!analysed) return false;
  }
  await tx.itemAiState.upsert({ where: { inventoryItemId: itemId }, create: { inventoryItemId: itemId, organizationId, finalizeStatus: "PENDING" }, update: { finalizeStatus: "PENDING" } });
  // completing an older book takes a minute or two of model calls: a person's quick fix goes first
  await enqueueJob({ organizationId, type: "CATALOG_FINALIZE", payload: { itemId, reason, ...(prepared ? {} : { mode: "complete" }) }, priority: prepared ? PRIORITY.interactive : PRIORITY.autoAnalysis, createdById: userId, dedupe: "itemId" }, tx);
  return true;
}

/** For every book of a lot whose composition or catalog text changed (best effort: never fails the change itself). */
export async function requestLotFinalize(organizationId: string, itemIds: string[], reason: string, userId: string | null) {
  for (const itemId of new Set(itemIds)) {
    await requestFinalize(organizationId, itemId, reason, userId).catch(() => false);
    // an approved book that just got into a catalog is priced; the job does nothing when it already was
    const approved = await db.inventoryItem.count({ where: { id: itemId, organizationId, reviewStatus: "APPROVED" } });
    if (approved) await requestPriceSuggestionForBook(organizationId, itemId, userId).catch(() => undefined);
  }
}
