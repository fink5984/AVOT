import "server-only";
import { db, type Tx } from "../db";
import { enqueueJob } from "../jobs/queue";
import { PRIORITY } from "../jobs/lanes";

/*
 * Asks the Catalog Finalizer (services/finalizer.ts) to look at a book again: after an approval, and when the book's
 * lot is created, changed or its catalog text edited. Only for books the AI 2.0 pipeline prepared (or that have a
 * design): older books are never processed automatically (see scripts/ai-backfill.ts).
 *
 * Kept apart from the finalizer so approval and lot services depend on nothing heavy.
 */
export async function requestFinalize(organizationId: string, itemId: string, reason: string, userId: string | null, tx: Tx = db): Promise<boolean> {
  const [state, design] = await Promise.all([
    tx.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { runId: true, designCopy: true } }),
    tx.itemDesign.findFirst({ where: { inventoryItemId: itemId }, select: { id: true } }),
  ]);
  if (!state?.runId && !state?.designCopy && !design) return false;
  await tx.itemAiState.upsert({ where: { inventoryItemId: itemId }, create: { inventoryItemId: itemId, organizationId, finalizeStatus: "PENDING" }, update: { finalizeStatus: "PENDING" } });
  await enqueueJob({ organizationId, type: "CATALOG_FINALIZE", payload: { itemId, reason }, priority: PRIORITY.interactive, createdById: userId, dedupe: "itemId" }, tx);
  return true;
}

/** For every book of a lot whose composition or catalog text changed (best effort: never fails the change itself). */
export async function requestLotFinalize(organizationId: string, itemIds: string[], reason: string, userId: string | null) {
  for (const itemId of new Set(itemIds)) await requestFinalize(organizationId, itemId, reason, userId).catch(() => false);
}
