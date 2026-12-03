import "server-only";
import type { Job } from "@prisma/client";
import { db } from "../db";
import { AppError } from "../errors";
import { log } from "../log";
import { asJson } from "../json";
import { getAiSettings } from "../ai/settings";
import { compositionsOf, directCover, type Direction } from "../ai/cover-director";
import type { AnalysisResult } from "../ai/schema";
import { autoCopy, badgeSupported, withGlossBadge } from "../design/content";
import { chooseCloseups } from "./closeups";
import { designCopySchema } from "../design/types";
import { makePlan, planSchema, type DesignPlan } from "../design/plan";
import { RendererUnavailable } from "../design/render";
import { writeAiGallery, type AiGalleryItem, type EvidenceRef } from "./gallery";
import { designPictures, designSubject, renderFinal, renderPreview, upsertDesign } from "./designs";
import { JobDeferred } from "../jobs/queue";
import type { DesignCopy } from "../design/types";
import type { PlanBrief } from "../design/plan";
import type { PipelineOutputs } from "./ai-outputs";

/** what a close-up of a cover may show */
const MAGNIFIED_KINDS = ["gloss", "dedication", "signature", "stamp", "illustration", "binding", "damage", "other"];

/*
 * Putting the art director's decisions (ai/cover-director.ts) into the book: its catalog pictures, and - when a person
 * asks to choose again - a new cover for a design that already exists.
 */

/** What the last analysis saw, with the photos it saw it on. */
export async function analysisFindings(itemId: string): Promise<{ text: string; assetIds: string[] }[]> {
  const run = await db.inventoryAnalysis.findFirst({ where: { inventoryItemId: itemId, kind: "catalog_ai", status: "COMPLETED", restoredAt: null }, orderBy: { finishedAt: "desc" }, select: { input: true, result: true } });
  const input = (run?.input ?? {}) as { images?: { imageId: string | null; assetId: string }[]; sources?: Record<string, { assetId: string }> };
  const assetOf = new Map<string, string>(Object.entries(input.sources ?? {}).map(([id, s]) => [id, s.assetId]));
  for (const i of input.images ?? []) if (i.imageId && !assetOf.has(i.imageId)) assetOf.set(i.imageId, i.assetId);
  return ((run?.result as unknown as AnalysisResult | null)?.findings ?? []).map((f) => ({
    text: [f.kind, f.transcription, f.attribution].filter(Boolean).join(" · "),
    assetIds: f.imageIds.map((id) => assetOf.get(id.replace(/-(top|bottom)$/, ""))).filter((x): x is string => !!x),
  }));
}

/**
 * The director's catalog pictures, in its order, over the recommendation in force: a picture that proves a finding, the
 * cover and the title page stay even when it left them out. A person's own gallery is never changed (writeAiGallery).
 */
export async function writeDirectedGallery(organizationId: string, itemId: string, chosen: Direction["gallery"]) {
  if (!chosen.length) return;
  const [entries, essential] = await Promise.all([
    db.itemGalleryEntry.findMany({ where: { inventoryItemId: itemId }, orderBy: { aiSortOrder: "asc" } }),
    db.photoAsset.findMany({ where: { inventoryItemId: itemId, deletedAt: null, category: { in: ["COVER", "TITLE_PAGE"] } }, select: { id: true } }),
  ]);
  const evidenceOf = (e: (typeof entries)[number] | undefined) => (e?.evidenceFor as EvidenceRef[] | null) ?? [];
  const picks: AiGalleryItem[] = chosen.map((c) => ({ assetId: c.assetId, reason: c.why ?? "נבחרה לקטלוג", evidenceFor: evidenceOf(entries.find((e) => e.assetId === c.assetId)) }));
  for (const e of entries.filter((x) => x.aiSelected)) {
    if (e.assetId && picks.some((p) => p.assetId === e.assetId)) continue;
    if (evidenceOf(e).length || (e.assetId && essential.some((a) => a.id === e.assetId))) picks.push({ assetId: e.assetId, cropId: e.cropId, reason: e.reason ?? "ראיה לממצא", evidenceFor: evidenceOf(e) });
  }
  await db.$transaction((tx) => writeAiGallery(tx, organizationId, itemId, picks, { assetId: chosen[0]!.assetId }), { timeout: 60_000 });
}

/**
 * The book's cover, composed at its approval: the director sees the photos together with the APPROVED headline and
 * description and decides the pictures, their number, cuts and arrangement. The texts come from the finalizer (checked
 * against the same approved text); the close-ups are the ones the analysis captioned. Without an answer the cover is
 * still made, from the default pictures. A person's own design is never replaced (upsertDesign).
 */
export async function composeApprovedCover(organizationId: string, itemId: string, copy: DesignCopy | null, job: Job | null) {
  const subject = await designSubject(organizationId, itemId, null);
  const settings = await getAiSettings(organizationId);
  const pictures = await designPictures(organizationId, subject.itemIds);
  let direction: Direction | null = null;
  try {
    direction = await directCover(organizationId, itemId, settings, { headline: subject.headline, description: subject.description }, { category: "interactive", job, findings: await analysisFindings(itemId) });
  } catch (err) {
    if (err instanceof JobDeferred) throw err;
    log.warn("cover direction not available at approval, using the default pictures", { itemId, err });
  }
  const chosen = direction ? compositionsOf(direction, new Set(pictures.map((p) => p.ref))) : null;
  const run = await db.inventoryAnalysis.findFirst({ where: { inventoryItemId: itemId, kind: "catalog_ai", status: "COMPLETED", pipelineVersion: 2, restoredAt: null }, orderBy: { finishedAt: "desc" }, select: { outputs: true } });
  const proposed = (run?.outputs as unknown as PipelineOutputs | null)?.design ?? null;
  const crops = await db.itemCrop.findMany({ where: { inventoryItemId: itemId, removedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, kind: true, width: true, height: true, forDesign: true } });
  const captioned = crops.filter((c) => copy?.captions[c.id] && MAGNIFIED_KINDS.includes(c.kind));
  let magnify: PlanBrief["magnify"] = (captioned.length ? captioned : crops.filter((c) => c.forDesign && MAGNIFIED_KINDS.includes(c.kind)))
    .slice(0, 2)
    .map((c) => ({ ref: `c:${c.id}`, shape: c.width / c.height > 2.2 ? ("rect" as const) : ("oval" as const) }));
  const said = `${subject.headline}\n${subject.description}`;
  const glossy = badgeSupported("GLOSSES", said);
  let written = copy ?? autoCopy({ headline: subject.headline, description: subject.description }, { title: subject.bookTitle, author: subject.author, printPlace: subject.printPlace });
  let shown = pictures;
  if (glossy) {
    // a copy with handwritten glosses shows one of them, whatever else it has
    const closeups = await chooseCloseups(organizationId, itemId, settings, { finds: direction?.finds ?? [], glossy, pictures: chosen?.main.length ?? 1, category: "interactive", job });
    if (closeups.magnify.length) magnify = closeups.magnify;
    shown = await designPictures(organizationId, subject.itemIds);
    written = withGlossBadge(written, said);
    const first = magnify[0]?.ref.slice(2);
    if (first && shown.some((p) => p.ref === `c:${first}` && p.role === "gloss") && !written.captions[first]) written = { ...written, captions: { ...written.captions, [first]: { he: "הגהה בכתב יד", en: null, quote: null } } };
  }
  // "no design needed" was said without seeing the photos: with several pictures worth showing there is one
  const family = proposed?.needed === false ? (glossy || (chosen?.main.length ?? 0) > 1 ? null : ("plain" as const)) : ((proposed?.family as PlanBrief["family"]) ?? null);
  const brief: PlanBrief | null = chosen ? { ...chosen, family, magnify, reason: chosen.why } : glossy && magnify.length ? { main: shown.filter((p) => !p.isCrop && (p.role === "title_page" || p.role === "cover")).slice(0, 2).map((p) => p.ref), family: null, magnify } : null;
  return upsertDesign(subject, { brief, copy: glossy ? written : copy, source: "AI" }, settings.pipeline.design);
}

/**
 * "עיצוב מחדש עם AI": the director looks at all the photos again, asked for something other than what is shown, and the
 * close-ups are chosen again from everything the book has by now (what a person added comes first). The texts stay; the
 * colours, faces and side change too. The final image is made at once. A failure leaves the design as it was, with the
 * reason on it.
 */
export async function runDirectionJob(job: Job) {
  const { designId } = job.payload as { designId: string };
  const design = await db.itemDesign.findUnique({ where: { id: designId } });
  if (!design || design.lotId) return;
  const { organizationId, inventoryItemId: itemId } = design;
  const settle = (error: string | null) => db.itemDesign.update({ where: { id: designId }, data: { status: design.finalKey ? "STALE" : "PREVIEW", error, updatedAt: new Date() } });
  try {
    const subject = await designSubject(organizationId, itemId, null);
    const settings = await getAiSettings(organizationId);
    const current = planSchema.safeParse(design.plan);
    const was = current.success ? current.data : null;
    const shownRefs = was?.images.map((i) => i.ref) ?? [];
    const said = `${subject.headline}\n${subject.description}`;
    const direction = await directCover(organizationId, itemId, settings, { headline: subject.headline, description: subject.description }, { category: "interactive", findings: await analysisFindings(itemId), current: was ? { assetIds: shownRefs.filter((r) => r.startsWith("a:")).map((r) => r.slice(2)), arrangement: was.arrangement } : null });
    const glossy = badgeSupported("GLOSSES", said);
    const closeups = await chooseCloseups(organizationId, itemId, settings, { finds: direction.finds, glossy, pictures: direction.covers[0]?.pictures.length ?? 1, category: "interactive" });
    const pictures = await designPictures(organizationId, subject.itemIds);
    const composed = compositionsOf(direction, new Set(pictures.map((p) => p.ref)));
    if (!composed) throw new AppError("CONFLICT", "לא התקבלה בחירת תמונות חדשה, העיצוב נשאר כפי שהיה");
    // should the first proposal still be what is on the cover now, one of the others takes its place
    const same = (c: { main: string[]; arrangement?: string | null }) => !!was && c.arrangement === was.arrangement && c.main.join() === shownRefs.join();
    const other = same(composed) ? composed.alternatives.find((c) => !same(c)) : undefined;
    const chosen = other ? { ...composed, ...other, alternatives: [composed, ...composed.alternatives.filter((c) => c !== other)] } : composed;
    const magnify = closeups.magnify.length ? closeups.magnify : (was?.magnifiers.map((m) => ({ ref: m.ref, shape: m.shape })) ?? []);
    const stored = designCopySchema.safeParse(design.copy);
    const copy = withGlossBadge(stored.success ? stored.data : autoCopy({ headline: subject.headline, description: subject.description }, { title: subject.bookTitle }), said);
    const plan = makePlan(pictures, { ...chosen, family: null, magnify, reason: composed.why }, copy, {
      seedKey: itemId,
      shuffle: Math.floor(Date.now() / 1000) % 100_000,
      history: was ? [was] : [],
      families: settings.pipeline.design.families,
      languages: was?.languages ?? settings.pipeline.design.languages,
      profile: was?.profile ?? settings.pipeline.design.profile,
      branding: was?.branding ?? { strip: true, logo: subject.isAvot },
    });
    await db.itemDesign.update({ where: { id: designId }, data: { plan: asJson(plan), aiPlan: asJson(plan), planSource: "AI", copy: asJson(copy), plainChosen: false, updatedAt: new Date() } });
    await writeDirectedGallery(organizationId, itemId, direction.gallery).catch((err) => log.warn("directed gallery not saved", { itemId, err }));
    await settle(null);
    await renderPreview(designId);
    await renderFinal(designId, job.createdById);
    await followInSingleBookLots(organizationId, itemId, plan, copy, job.createdById).catch((err) => log.warn("lot cover not updated after the new design", { itemId, err }));
  } catch (err) {
    log.warn("cover direction failed", { designId, err });
    await settle(err instanceof AppError || err instanceof RendererUnavailable ? err.message : "בחירת התמונות מחדש נכשלה, העיצוב נשאר כפי שהיה");
  }
}

/** The cover of a lot that holds this book alone is the book's cover with the lot's number: it follows, unless a person made it. */
async function followInSingleBookLots(organizationId: string, itemId: string, plan: DesignPlan, copy: DesignCopy, userId: string | null) {
  for (const lot of await db.itemDesign.findMany({ where: { inventoryItemId: itemId, lotId: { not: null } } })) {
    if (lot.planSource === "MANUAL" || (await designSubject(organizationId, itemId, lot.lotId)).itemIds.length !== 1) continue;
    const own = planSchema.safeParse(lot.plan);
    await db.itemDesign.update({ where: { id: lot.id }, data: { plan: asJson({ ...plan, branding: own.success ? own.data.branding : plan.branding }), aiPlan: asJson(plan), planSource: "AI", copy: asJson(copy), plainChosen: false, error: null, updatedAt: new Date() } });
    await renderFinal(lot.id, userId);
  }
}
