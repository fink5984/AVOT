import "server-only";
import sharp from "sharp";
import type { PhotoProcessing } from "@avot/shared";
import { db } from "../db";
import { kickQueue } from "../jobs/queue";
import type { UserPrincipal } from "../auth/principal";
import { resolveItemTarget } from "./inventory";
import { getLotForUser } from "./lots";
import { log } from "../log";
import { notFound } from "../errors";
import { keys, storage } from "../storage";
import { rasterizeStrokes } from "@/lib/imaging/segment";
import { exclusive, readOriented } from "./book-image";
import { composeObject, photoAlpha } from "../cutout/compose";
import { engineName, requestMask } from "../cutout/engine";
import { openHoles, type Picture } from "../cutout/holes";
import { storeCutout } from "../design/cutout";
import { deriveImages, enqueueFinalStage, flattenColor, parseProcessing, processingFingerprint, type ProcessingResultInfo } from "./derivatives";

/** One run of the model, measured: every run counts in the cost report, a close look too. */
async function measuredRun(asset: { id: string; organizationId: string }, picture: Buffer): Promise<Buffer> {
  const started = Date.now();
  const run = { organizationId: asset.organizationId, assetId: asset.id };
  try {
    const { mask, metrics, engine } = await requestMask(picture);
    await db.cutoutRun.create({ data: { ...run, engine, ok: true, ms: metrics.ms, cpuMs: metrics.cpuMs, peakMb: metrics.peakMb } });
    return mask;
  } catch (err) {
    // a failed attempt used the machine too
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await db.cutoutRun
      .create({ data: { ...run, engine: engineName(), ok: false, ms: Date.now() - started, cpuMs: 0, peakMb: 0, error } })
      .catch((e) => log.warn("cutout run not recorded", { assetId: asset.id, err: e }));
    throw err;
  }
}

/** The mask of this photo at this rotation: computed once (the whole picture, then close looks at openings) and kept. */
async function maskFor(asset: { id: string; organizationId: string }, rotation: number, oriented: () => Promise<Picture>): Promise<Buffer> {
  const store = storage();
  const key = keys.objectMask(asset.organizationId, asset.id, rotation);
  const kept = await store.getBuffer(key).catch(() => null);
  if (kept) return kept;
  const picture = await oriented();
  const jpeg = await sharp(Buffer.from(picture.data.buffer, picture.data.byteOffset, picture.data.length), { raw: { width: picture.width, height: picture.height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
  let mask = await measuredRun(asset, jpeg);
  try {
    mask = (await openHoles(picture, mask, (crop) => measuredRun(asset, crop))).mask;
  } catch (err) {
    // the first mask is still good; a person can correct it
    log.warn("close look failed", { assetId: asset.id, err });
  }
  await store.putBuffer(key, mask, "image/png");
  return mask;
}

/** photos of the item still on their way to being cut (waiting in the queue or being cut now) */
export async function cuttingPending(itemId: string): Promise<number> {
  const rows = await db.photoAsset.findMany({ where: { inventoryItemId: itemId, deletedAt: null, imageState: { in: ["QUEUED", "PREVIEW_READY"] } }, select: { processing: true } });
  return rows.filter((r) => {
    const p = parseProcessing(r.processing);
    return p?.settings.method === "object" && !p.held;
  }).length;
}

/** The last cut of an item is over (done or given up): an analysis that waits for it starts now, not at its next look. */
export async function wakeWaitingAnalysis(itemId: string): Promise<void> {
  if (await cuttingPending(itemId)) return;
  const woken = await db.job.updateMany({ where: { type: "AI_ANALYZE", status: "QUEUED", payload: { path: ["itemId"], equals: itemId } }, data: { runAfter: new Date() } });
  if (woken.count) kickQueue();
}

/** "Finish item": every photo of the book that waits for it goes to the cutting queue. */
export async function releaseHeldPhotos(user: UserPrincipal, targetId: string): Promise<{ released: number }> {
  const target = await resolveItemTarget(user.organizationId, targetId);
  if (!target) throw notFound("הספר");
  if (target.lot) await getLotForUser(user, targetId);
  const assets = await db.photoAsset.findMany({ where: { inventoryItemId: target.itemId, deletedAt: null, imageState: "QUEUED" }, select: { id: true, processing: true } });
  let released = 0;
  for (const a of assets) {
    const processing = parseProcessing(a.processing);
    if (!processing?.held) continue;
    const { held: _held, ...next } = processing;
    await db.photoAsset.update({ where: { id: a.id }, data: { processing: next as object, imageState: "PREVIEW_READY" } });
    await enqueueFinalStage(user.organizationId, a.id);
    released++;
  }
  return { released };
}

/** The stored mask of a photo, for the correction editor. */
export async function objectMask(organizationId: string, assetId: string): Promise<Buffer> {
  const asset = await db.photoAsset.findFirst({ where: { id: assetId, organizationId, deletedAt: null }, select: { id: true, organizationId: true, processing: true } });
  const processing = asset ? parseProcessing(asset.processing) : null;
  const png = asset && processing ? await storage().getBuffer(keys.objectMask(asset.organizationId, asset.id, processing.settings.rotation)).catch(() => null) : null;
  if (!png) throw notFound("החיתוך");
  return png;
}

/** The CUTOUT job: the full-resolution picture of an object photo. The original is only read. */
export async function finalizeObjectAsset(assetId: string, original: Buffer, processing: PhotoProcessing): Promise<void> {
  const asset = await db.photoAsset.findUniqueOrThrow({ where: { id: assetId } });
  const started = Date.now();
  const fp = processingFingerprint(processing);
  const s = processing.settings;
  // a phone photo is turned the way its EXIF says (readOriented does that), plus what a person asked for. Unlike the
  // books' camera profile, the rotation here is NOT against the sensor frame: that laid upright phone photos on their side
  const residual = s.rotation;

  // the model sees a smaller copy of the oriented picture
  const mask = await maskFor(asset, s.rotation, () => readOriented(original, 2048, residual));

  const made = await exclusive(async () => {
    const full = await readOriented(original, null, residual);
    const forced = processing.edits?.strokes?.length ? rasterizeStrokes(processing.edits.strokes, full.width, full.height) : null;
    const alpha = await photoAlpha(mask, full.width, full.height, forced);
    return composeObject(full, alpha, processing);
  });

  // settings changed while we worked: a newer job is queued, drop this result
  const fresh = await db.photoAsset.findUnique({ where: { id: assetId }, select: { processing: true, processedKey: true } });
  const current = fresh ? parseProcessing(fresh.processing) : null;
  if (!fresh || !current || processingFingerprint(current) !== fp) return;

  const result = (state: "DONE" | "NEEDS_REVIEW", width: number, height: number): ProcessingResultInfo => ({
    stage: "full",
    state,
    confidence: state === "DONE" ? 1 : 0,
    warnings: state === "DONE" ? [] : ["TOO_SMALL"],
    bounds: made?.bounds ?? null,
    applied: { rotation: s.rotation, backgroundRemoved: state === "DONE", cropped: state === "DONE" && s.autoCrop },
    width,
    height,
    ms: Date.now() - started,
    fp,
    at: Date.now(),
  });
  if (!made) {
    await db.photoAsset.update({ where: { id: assetId }, data: { imageState: "NEEDS_REVIEW", processingResult: result("NEEDS_REVIEW", asset.width ?? 0, asset.height ?? 0) as object } });
    await wakeWaitingAnalysis(asset.inventoryItemId);
    return;
  }

  const store = storage();
  const key = keys.processed(asset.organizationId, asset.id, made.ext);
  await store.putBuffer(key, made.data, made.mime);
  if (fresh.processedKey && fresh.processedKey !== key) await store.delete(fresh.processedKey).catch(() => undefined);
  await storeCutout(asset, key, processing, made.cutout);
  const { thumb, preview } = await deriveImages(made.data, flattenColor(processing));
  const thumbKey = keys.thumb(asset.organizationId, asset.id);
  const previewKey = keys.preview(asset.organizationId, asset.id);
  await store.putBuffer(thumbKey, thumb, "image/webp");
  await store.putBuffer(previewKey, preview, "image/jpeg");
  await db.photoAsset.update({
    where: { id: assetId },
    data: {
      thumbKey,
      previewKey,
      processedKey: key,
      processedMime: made.mime,
      processedWidth: made.width,
      processedHeight: made.height,
      imageState: "DONE",
      processingResult: result("DONE", made.width, made.height) as object,
    },
  });
  await wakeWaitingAnalysis(asset.inventoryItemId);
}
