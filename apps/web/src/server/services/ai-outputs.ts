import "server-only";
import { db } from "../db";
import { log } from "../log";
import { asJson } from "../json";
import type { Composition, CompositionContext, CropFact, GuardedGallery, ImageFact, visualFacts } from "../ai/composition";
import { guardCategories } from "../ai/composition";
import type { PipelineSettings } from "../ai/pipeline-settings";
import type { Comparable, Estimate } from "../ai/valuation";
import { contentHashOf } from "../design/content";
import type { DesignCopy } from "../design/types";
import type { PlanBrief } from "../design/plan";
import { categoryIdsByName, writeItemCategories } from "./categories";
import { tryMakeCrop, sourceFileOf, type SourceKind } from "./crops";
import { writeAiGallery, type AiGalleryItem, type GalleryRef } from "./gallery";
import { saveValuation } from "./valuations";
import { designPictures, designSubject, enqueueRender, renderPreview, upsertDesign, wantsDesign } from "./designs";
import { compositionsOf, type Direction } from "../ai/cover-director";
import { writeDirectedGallery } from "./art-direction";
import { RendererUnavailable } from "../design/render";

/*
 * Writes what the pipeline recommended into the book's catalog preparation - after the item fields were applied. The
 * recommendation itself stays on the run (InventoryAnalysis.outputs) unchanged; the item tables hold the state in force,
 * and anything a person already edited there (categories, gallery, close-ups, manual design) is left alone.
 * Every part is independent: a failure of one is recorded and the others still happen.
 */

/** What the run recorded: the AI's own recommendation, never edited afterwards. */
export interface PipelineOutputs {
  schema: 2;
  composed: boolean;
  highlight: Composition["highlight"] | null;
  categories: ReturnType<typeof guardCategories> | null;
  estimate: Estimate | null;
  comparables: Comparable[];
  gallery: GuardedGallery | null;
  crops: CropFact[];
  cropChoices: Composition["crops"];
  images: ImageFact[];
  findings: ReturnType<typeof visualFacts>["findings"];
  design: Composition["design"] | null;
  /** what could not be produced (partial result), in Hebrew */
  partial: string[];
  droppedRegions: string[];
}

export interface OutputSource {
  /** where each sent image came from: which file kind the model saw */
  sources: Record<string, { assetId: string; sourceKind: SourceKind }>;
}

export async function applyOutputs(a: {
  organizationId: string;
  itemId: string;
  runId: string;
  outputs: PipelineOutputs;
  sources: OutputSource["sources"];
  settings: PipelineSettings;
  imagesFingerprint: string | null;
  userId: string | null;
  source?: "AI" | "BACKFILL";
  /** the art director, who sees the photos: chooses the catalog pictures and what the cover is made of */
  direct?: (text: { headline: string; description: string }, findings: { text: string; assetIds: string[] }[]) => Promise<Direction>;
}): Promise<{ problems: string[] }> {
  const { organizationId, itemId, outputs: o } = a;
  const problems: string[] = [];
  const part = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      log.warn("ai output not applied", { itemId, runId: a.runId, part: name, err });
      problems.push(`${name}: לא נשמר (${err instanceof Error ? err.message.slice(0, 200) : "שגיאה"})`);
    }
  };
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId }, select: { catalogHeadline: true, catalogDescription: true } });
  if (!item) return { problems: ["הספר לא נמצא"] };
  const contentHash = contentHashOf(item.catalogHeadline, item.catalogDescription);

  await part("קטגוריות", async () => {
    if (!o.categories) return;
    await db.$transaction(async (tx) => {
      const ids = await categoryIdsByName(organizationId, o.categories!, tx);
      if (!ids.primaryId && !ids.secondaryIds.length && !ids.attributeIds.length) return;
      await writeItemCategories(tx, organizationId, itemId, ids, { source: "AI", runId: a.runId, confidence: o.categories!.confidence });
    });
  });

  await part("הערכת שווי", async () => {
    if (!o.estimate) return;
    await saveValuation(db, { organizationId, itemId, runId: a.runId, source: a.source ?? "AI", estimate: o.estimate, comparables: o.comparables, contentHash, createdById: a.userId });
    await db.itemAiState.updateMany({ where: { inventoryItemId: itemId }, data: { valuationStale: null } });
  });

  /* close-ups: cut by the server from the same file the model saw */
  const cropIdByKey = new Map<string, string>();
  await part("תקריבים", async () => {
    const state = await db.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { cropsTouchedAt: true } });
    const existing = await db.itemCrop.findMany({ where: { inventoryItemId: itemId }, include: { sourceAsset: { include: { files: true } } } });
    // a person's crop edits are kept: new suggestions are not added on top of them
    if (state?.cropsTouchedAt) return;
    for (const old of existing.filter((c) => c.source === "AI" && !c.removedAt)) {
      await db.itemCrop.update({ where: { id: old.id }, data: { removedAt: new Date(), updatedAt: new Date() } });
      await db.itemGalleryEntry.deleteMany({ where: { cropId: old.id } });
    }
    const choice = new Map(o.cropChoices.map((c) => [c.key, c]));
    for (const c of o.crops) {
      const pick = choice.get(c.key);
      const src = a.sources[c.imageId];
      if (!src) continue;
      const asset = await db.photoAsset.findFirst({ where: { id: c.assetId, inventoryItemId: itemId, deletedAt: null }, include: { files: true } });
      if (!asset || !sourceFileOf(asset, src.sourceKind)) continue;
      const made = await tryMakeCrop({
        organizationId,
        itemId,
        assetId: c.assetId,
        sourceKind: src.sourceKind,
        box: c.box,
        kind: c.kind,
        findingKey: c.findingKey,
        caption: pick?.caption ?? c.caption,
        reason: c.reason,
        confidence: c.confidence,
        forGallery: pick?.forGallery ?? false,
        forDesign: pick?.forDesign ?? false,
        source: "AI",
        runId: a.runId,
      });
      if (made) cropIdByKey.set(c.key, made.id);
    }
  });

  const assetOfImage = new Map(o.images.map((i) => [i.id, i.assetId]));
  const refOf = (id: string): GalleryRef | null => (assetOfImage.has(id) ? { assetId: assetOfImage.get(id)! } : cropIdByKey.has(id) ? { cropId: cropIdByKey.get(id)! } : null);
  const findingLabel = new Map(o.findings.map((f) => [f.key, [f.transcription, f.attribution].filter(Boolean).join(" · ").slice(0, 120) || f.kind]));

  await part("גלריה", async () => {
    if (!o.gallery) return;
    const picks: AiGalleryItem[] = [];
    for (const g of o.gallery.items) {
      const ref = refOf(g.ref);
      if (ref) picks.push({ ...ref, reason: g.reason, evidenceFor: g.evidenceFor.map((k) => ({ key: k, label: findingLabel.get(k) ?? k })) });
    }
    if (!picks.length) return;
    const main = o.gallery.main ? refOf(o.gallery.main) : null;
    await db.$transaction((tx) => writeAiGallery(tx, organizationId, itemId, picks, main), { timeout: 60_000 });
    await db.itemAiState.updateMany({ where: { inventoryItemId: itemId }, data: { galleryStale: null } });
  });

  /* the art director looks at the photos themselves. Without an answer, the composition's own choices stay. */
  let direction: Direction | null = null;
  if (a.direct && a.settings.design.enabled) {
    try {
      direction = await a.direct(
        { headline: item.catalogHeadline ?? "", description: item.catalogDescription ?? "" },
        o.findings.map((f) => ({ text: findingLabel.get(f.key) ?? f.kind, assetIds: f.imageIds.map((id) => assetOfImage.get(id)).filter((x): x is string => !!x) })),
      );
      await writeDirectedGallery(organizationId, itemId, direction.gallery);
    } catch (err) {
      log.warn("art direction not available, keeping the composition's choices", { itemId, runId: a.runId, err });
    }
  }

  /* the cover design: texts from the model, verified again against the catalog text at every render */
  let copy: DesignCopy | null = null;
  let brief: PlanBrief | null = null;
  if (o.design) {
    const refString = (id: string) => {
      const r = refOf(id);
      return r ? (r.cropId ? `c:${r.cropId}` : `a:${r.assetId}`) : null;
    };
    const captions: DesignCopy["captions"] = {};
    for (const m of o.design.magnify) {
      const cropId = cropIdByKey.get(m.key);
      if (cropId && m.captionHe) captions[cropId] = { he: m.captionHe.slice(0, 120), en: m.captionEn?.slice(0, 120) ?? null, quote: m.quote?.slice(0, 400) ?? null };
    }
    const quotes = Object.fromEntries(Object.entries(o.design.copy.quotes).filter((e): e is [string, string] => !!e[1]).map(([k, v]) => [k, v.slice(0, 400)]));
    copy = { ...o.design.copy, quotes, captions };
    // a title page is shown without the page facing it, when the analysis marked where it is
    const boxes: NonNullable<PlanBrief["boxes"]> = {};
    for (const c of o.crops) if (c.kind === "title_page" && c.box.w * c.box.h < 0.75) boxes[`a:${c.assetId}`] ??= c.box;
    brief = {
      boxes,
      family: o.design.needed ? (o.design.family as PlanBrief["family"]) : "plain",
      main: o.design.mainImages.map(refString).filter((x): x is string => !!x),
      magnify: o.design.magnify.map((m) => ({ ref: refString(m.key) ?? "", shape: m.shape })).filter((m) => m.ref.startsWith("c:")),
      reason: o.design.reason,
    };
  }

  await db.itemAiState.upsert({
    where: { inventoryItemId: itemId },
    create: { inventoryItemId: itemId, organizationId, runId: a.runId, highlight: o.highlight ? asJson(o.highlight) : undefined, designCopy: copy ? asJson(copy) : undefined, contentHash, imagesFingerprint: a.imagesFingerprint },
    update: { runId: a.runId, ...(o.highlight ? { highlight: asJson(o.highlight) } : {}), ...(copy ? { designCopy: asJson(copy) } : {}), contentHash, imagesFingerprint: a.imagesFingerprint },
  });

  await part("עיצוב", async () => {
    if (!a.settings.design.enabled) return;
    const subject = await designSubject(organizationId, itemId, null);
    const special = !!o.highlight?.main && o.highlight.verified;
    if (!wantsDesign(a.settings.design, { houseId: null, aiNeeded: o.design?.needed ?? true, special, estimate: o.estimate?.mid ?? o.estimate?.low ?? null })) return;
    // what the director saw decides the pictures, their number, cuts and arrangement; the look and close-ups stay
    const directed = direction ? compositionsOf(direction, new Set((await designPictures(organizationId, subject.itemIds)).map((p) => p.ref))) : null;
    if (directed) {
      // "no design needed" was said without seeing the photos: with several pictures worth showing there is one
      const family = brief?.family === "plain" && directed.main.length > 1 ? null : (brief?.family ?? null);
      brief = { ...directed, family, magnify: brief?.magnify ?? [], reason: directed.why ?? brief?.reason ?? null };
    }
    const design = await upsertDesign(subject, { brief, copy, source: "AI" }, a.settings.design);
    if (!design) return;
    await db.itemAiState.updateMany({ where: { inventoryItemId: itemId }, data: { designStale: null } });
    try {
      await renderPreview(design.id);
    } catch (err) {
      // the design is saved; the picture is made again when the renderer is available
      if (!(err instanceof RendererUnavailable)) throw err;
      await db.itemDesign.update({ where: { id: design.id }, data: { error: err.message } });
      problems.push(`עיצוב: ${err.message}`);
    }
    if (subject.approved) await enqueueRender(organizationId, design.id, a.userId);
  });

  return { problems };
}

export type { CompositionContext };
