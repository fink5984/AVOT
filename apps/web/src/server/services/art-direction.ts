import "server-only";
import type { Job } from "@prisma/client";
import { db } from "../db";
import { AppError } from "../errors";
import { log } from "../log";
import { asJson } from "../json";
import { getAiSettings } from "../ai/settings";
import { compositionsOf, directCover, type Direction } from "../ai/cover-director";
import type { AnalysisResult } from "../ai/schema";
import { autoCopy } from "../design/content";
import { designCopySchema } from "../design/types";
import { makePlan, planSchema } from "../design/plan";
import { RendererUnavailable } from "../design/render";
import { writeAiGallery, type AiGalleryItem, type EvidenceRef } from "./gallery";
import { designPictures, designSubject, renderPreview } from "./designs";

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
export async function writeDirectedGallery(organizationId: string, itemId: string, chosen: Direction["gallery"], opts: { recommendationOnly?: boolean } = {}) {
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
  await db.$transaction((tx) => writeAiGallery(tx, organizationId, itemId, picks, { assetId: chosen[0]!.assetId }, opts), { timeout: 60_000 });
}

/**
 * "בחירת תמונות מחדש": the director looks at all the photos again and the book's design gets its new compositions. The
 * texts, the close-ups and the look stay; a failure leaves the design as it was, with the reason on it.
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
    const direction = await directCover(organizationId, itemId, settings, { headline: subject.headline, description: subject.description }, { category: "interactive", findings: await analysisFindings(itemId) });
    const pictures = await designPictures(organizationId, subject.itemIds);
    const chosen = compositionsOf(direction, new Set(pictures.map((p) => p.ref)));
    if (!chosen) throw new AppError("CONFLICT", "לא התקבלה בחירת תמונות חדשה, העיצוב נשאר כפי שהיה");
    const current = planSchema.safeParse(design.plan);
    const stored = designCopySchema.safeParse(design.copy);
    const copy = stored.success ? stored.data : autoCopy({ headline: subject.headline, description: subject.description }, { title: subject.bookTitle });
    const was = current.success ? current.data : null;
    const plan = makePlan(
      pictures,
      { ...chosen, family: was && was.family !== "plain" ? was.family : null, magnify: was?.magnifiers.map((m) => ({ ref: m.ref, shape: m.shape })) ?? [], reason: chosen.why },
      copy,
      { seedKey: itemId, shuffle: Math.floor(Date.now() / 1000) % 100_000, families: settings.pipeline.design.families, languages: was?.languages ?? settings.pipeline.design.languages, profile: was?.profile ?? settings.pipeline.design.profile, branding: was?.branding ?? { strip: true, logo: subject.isAvot } },
    );
    await db.itemDesign.update({ where: { id: designId }, data: { plan: asJson(plan), aiPlan: asJson(plan), planSource: "AI", plainChosen: false, updatedAt: new Date() } });
    await writeDirectedGallery(organizationId, itemId, direction.gallery, { recommendationOnly: subject.approved }).catch((err) => log.warn("directed gallery not saved", { itemId, err }));
    await settle(null);
    await renderPreview(designId);
  } catch (err) {
    log.warn("cover direction failed", { designId, err });
    await settle(err instanceof AppError || err instanceof RendererUnavailable ? err.message : "בחירת התמונות מחדש נכשלה, העיצוב נשאר כפי שהיה");
  }
}
