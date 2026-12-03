import "server-only";
import type { Job } from "@prisma/client";
import { db } from "../db";
import { log } from "../log";
import { asJson } from "../json";
import { JobDeferred } from "../jobs/queue";
import { getAiSettings } from "../ai/settings";
import type { AnalysisResult } from "../ai/schema";
import { contentHashOf } from "../design/content";
import { backfillItem, planItem, type Capability } from "./ai-backfill";
import { findDesign } from "./designs";
import { finalizeItem } from "./finalizer";

/*
 * A book that was analysed before the catalog preparation existed gets what newer books have - at its next approval,
 * once: categories, close-ups, catalog pictures, the cover (from the approved text), and the estimate only while the
 * market research is switched on. Its title, description, fields, price and approval are never changed
 * (services/ai-backfill.ts). Asked for by finalize-request.ts; later approvals go to the finalizer like any book's.
 */

export async function runCompletionJob(job: Job) {
  const { itemId } = job.payload as { itemId: string };
  try {
    await completeApprovedBook(job.organizationId, itemId, job.createdById, job);
  } catch (err) {
    if (err instanceof JobDeferred) throw err;
    await db.itemAiState.updateMany({ where: { inventoryItemId: itemId }, data: { finalizeStatus: "FAILED", finalizeNotes: asJson([err instanceof Error ? err.message.slice(0, 300) : "שגיאה"]) } });
    throw err;
  }
}

/** the highlight the old analysis already found: shown with the preparation, at no cost */
async function highlightFromAnalysis(organizationId: string, itemId: string) {
  const state = await db.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { highlight: true } });
  if (state?.highlight) return;
  const run = await db.inventoryAnalysis.findFirst({ where: { inventoryItemId: itemId, kind: "catalog_ai", status: "COMPLETED", restoredAt: null }, orderBy: { finishedAt: "desc" }, select: { result: true } });
  const found = (run?.result as unknown as AnalysisResult | null)?.catalogHighlight;
  if (!found || found.status !== "found" || !found.mainFeature) return;
  const highlight = asJson({ main: found.mainFeature, reason: found.reason ?? null, verified: !!found.verified, secondary: found.secondaryFeatures ?? [], imageIds: [] });
  await db.itemAiState.upsert({ where: { inventoryItemId: itemId }, create: { inventoryItemId: itemId, organizationId, highlight }, update: { highlight } });
}

export async function completeApprovedBook(organizationId: string, itemId: string, userId: string | null, job: Job | null = null) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId }, select: { reviewStatus: true, catalogHeadline: true, catalogDescription: true } });
  const settings = item ? await getAiSettings(organizationId) : null;
  if (!item || !settings || item.reviewStatus !== "APPROVED" || !settings.pipeline.enabled || !settings.pipeline.design.autoFinalize) {
    await db.itemAiState.updateMany({ where: { inventoryItemId: itemId }, data: { finalizeStatus: null } });
    return null;
  }
  await highlightFromAnalysis(organizationId, itemId);
  const priced = settings.pipeline.market.enabled && settings.research.enabled;
  const wanted: Capability[] = ["categories", "gallery", "crops", ...(priced ? (["valuation"] as const) : []), "design"];
  // each part is independent: one that fails is noted and the others still happen
  const results = await backfillItem(organizationId, await planItem(organizationId, itemId, wanted), { costUsd: 0, calls: 0 }, { maxCostUsd: 1, maxCalls: null });
  const failed = results.filter((r) => !r.ok);
  if (failed.length) log.warn("completion at approval: some parts failed", { itemId, failed });

  // the cover was just composed from the approved text: the finalizer renders it and does not choose again
  if (await findDesign(organizationId, itemId, null)) {
    const done = { finalizedAt: new Date(), contentHash: contentHashOf(item.catalogHeadline ?? "", item.catalogDescription ?? "") };
    await db.itemAiState.upsert({ where: { inventoryItemId: itemId }, create: { inventoryItemId: itemId, organizationId, ...done }, update: done });
  }
  await finalizeItem(organizationId, itemId, userId, job);
  return { results };
}
