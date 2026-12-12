import "server-only";
import { db, type Tx } from "../db";
import { enqueueJob } from "../jobs/queue";

/*
 * Asks for a suggested starting price (services/price-suggestions.ts runs it). Kept apart so approval depends on
 * nothing heavy. An automatic request (after an approval) is skipped by the job when the text did not change.
 */
export async function requestPriceSuggestion(organizationId: string, lotId: string, userId: string | null, opts: { auto: boolean }, tx: Tx = db) {
  await enqueueJob({ organizationId, type: "PRICE_SUGGEST", payload: { lotId, auto: opts.auto }, createdById: userId, dedupe: "lotId" }, tx);
}

/** The book was approved: the active lot it is in, when there is one. */
export async function requestPriceSuggestionForBook(organizationId: string, itemId: string, userId: string | null, tx: Tx = db) {
  const member = await tx.lotMember.findFirst({ where: { organizationId, inventoryItemId: itemId, isActive: true, removedAt: null }, select: { lotId: true } });
  if (member) await requestPriceSuggestion(organizationId, member.lotId, userId, { auto: true }, tx);
}
