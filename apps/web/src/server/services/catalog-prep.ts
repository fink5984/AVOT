import "server-only";
import { db } from "../db";
import { notFound } from "../errors";
import type { UserPrincipal } from "../auth/principal";
import { canUser } from "../auth/permissions";
import { getAiSettings } from "../ai/settings";
import type { ProgressInfo } from "../ai/run-context";
import { itemCategories, listCategories } from "./categories";
import { TAG_OPTIONS } from "../bidspirit/tags";
import { getItemGallery } from "./gallery";
import { itemCrops } from "./crops";
import { latestItemValuation } from "./valuations";
import { coverOwner, designView } from "./designs";
import { activeLotOfItem } from "./lot-members";

/* Everything the book screen's "הכנה לקטלוג" area shows, with what the user may do and see. */

export async function getCatalogPrep(user: UserPrincipal, itemId: string) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, select: { id: true, reviewStatus: true, aiStatus: true, aiState: true, bidspiritTags: true, bidspiritTagsManual: true } });
  if (!item) throw notFound("הספר");
  const canEdit = canUser(user, "catalogPrep.edit");
  const seesValue = canUser(user, "valuation.view");
  const [categories, categoryList, gallery, crops, valuation, design, run, settings, lot] = await Promise.all([
    itemCategories(itemId),
    listCategories(user.organizationId, { activeOnly: true }),
    getItemGallery(user.organizationId, itemId),
    itemCrops(user.organizationId, itemId),
    seesValue ? latestItemValuation(user.organizationId, itemId) : null,
    designView(user, itemId, null),
    db.inventoryAnalysis.findFirst({ where: { inventoryItemId: itemId, kind: "catalog_ai" }, orderBy: { createdAt: "desc" }, select: { id: true, status: true, progress: true, error: true, pipelineVersion: true, finishedAt: true } }),
    getAiSettings(user.organizationId),
    activeLotOfItem(itemId),
  ]);
  const state = item.aiState;
  const highlight = (state?.highlight ?? null) as { main?: string | null; secondary?: string[]; reason?: string | null; verified?: boolean } | null;
  return {
    canEdit,
    seesValue,
    approved: item.reviewStatus === "APPROVED",
    aiActive: item.aiStatus === "QUEUED" || item.aiStatus === "RUNNING",
    pipelineEnabled: settings.pipeline.enabled,
    prepared: !!state?.runId,
    run: run ? { id: run.id, status: run.status, pipeline: run.pipelineVersion === 2, progress: (run.progress as unknown as ProgressInfo | null) ?? null, error: run.error, finishedAt: run.finishedAt?.toISOString() ?? null } : null,
    highlight: highlight?.main ? { main: highlight.main, secondary: highlight.secondary ?? [], reason: highlight.reason ?? null, verified: !!highlight.verified } : null,
    categories,
    categoryList: categoryList.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
    tags: { codes: item.bidspiritTags ?? [], manual: item.bidspiritTagsManual },
    tagOptions: TAG_OPTIONS,
    gallery,
    crops,
    valuation,
    design,
    finalize: state?.finalizeStatus ? { status: state.finalizeStatus, notes: (state.finalizeNotes as string[] | null) ?? [], at: state.finalizedAt?.toISOString() ?? null } : null,
    stale: { valuation: state?.valuationStale ?? null, gallery: state?.galleryStale ?? null, design: state?.designStale ?? null },
    lot: lot ? { id: lot.id, lotNumber: lot.lotNumber, sharedCover: (await coverOwner(user.organizationId, itemId, lot.id)).shared } : null,
  };
}
export type CatalogPrep = Awaited<ReturnType<typeof getCatalogPrep>>;
