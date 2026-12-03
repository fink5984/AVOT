import "server-only";
import { randomUUID, createHash } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import type { ItemCrop, PhotoAsset, PhotoFile } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import { log } from "../log";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { keys, storage } from "../storage";
import { validBox, type Box } from "../ai/composition";
import { CROP_KINDS } from "../ai/schema";

/*
 * Close-ups. The AI (or a person) decides WHAT to cut; the server cuts it with Sharp from the best file in the same
 * geometry the box refers to, and stores it as a separate derivative linked to its source. The source is never
 * changed and nothing is ever generated or retouched.
 *
 * Coordinates: {x,y,w,h} relative 0..1, origin top-left, of the source AFTER EXIF orientation and the photo's view
 * rotation - the same picture the model saw (the processed image where one exists, else the original).
 */

export type SourceKind = "processed" | "original" | "preview";

const DISPLAYABLE = new Set(["image/jpeg", "image/png", "image/webp", "image/tiff"]);
/** a close-up whose area has less than this on its long edge is flagged as low resolution */
export const MIN_CROP_EDGE = 600;
const MAX_CROP_EDGE = 2600;

type Asset = PhotoAsset & { files: PhotoFile[] };

/** The file of a photo that a box of `kind` refers to. A preview of a photo without processing has the original's geometry. */
export function sourceFileOf(asset: Asset, kind: SourceKind): { key: string; kind: SourceKind } | null {
  const primary = asset.files.find((f) => f.role === "PRIMARY" && f.uploadStatus === "VERIFIED" && DISPLAYABLE.has(f.mimeType));
  if (kind === "processed") return asset.processedKey ? { key: asset.processedKey, kind } : null;
  if (kind === "original") return primary ? { key: primary.storageKey, kind } : null;
  if (!asset.processing && primary) return { key: primary.storageKey, kind: "original" };
  return asset.previewKey ? { key: asset.previewKey, kind: "preview" } : null;
}

/** The default source for a new manual close-up: what the gallery shows. */
export function defaultSourceKind(asset: Asset): SourceKind {
  if ((asset.imageState === "DONE" || asset.imageState === "NEEDS_REVIEW") && asset.processedKey) return "processed";
  if (sourceFileOf(asset, "original")) return "original";
  return "preview";
}

/** Changes when the picture a box refers to changed (rotated, reprocessed, replaced). */
export function sourceFingerprint(asset: Asset, kind: SourceKind): string {
  const file = sourceFileOf(asset, kind);
  const processing = kind === "processed" ? ((asset.processingResult as { fp?: string; width?: number; height?: number } | null) ?? null) : null;
  return createHash("sha1")
    .update(JSON.stringify([file?.key ?? null, asset.rotation, processing?.fp ?? null, processing?.width ?? null, processing?.height ?? null]))
    .digest("hex")
    .slice(0, 16);
}

async function oriented(buffer: Buffer, rotation: number): Promise<{ data: Buffer; width: number; height: number }> {
  const a = await sharp(buffer, { failOn: "error" }).rotate().toBuffer();
  const b = rotation ? await sharp(a).rotate(rotation).toBuffer() : a;
  const meta = await sharp(b).metadata();
  return { data: b, width: meta.width ?? 0, height: meta.height ?? 0 };
}

/** The exact pixel rectangle of a relative box (a thin margin around it, clamped to the image). */
export function pixelBox(box: Box, width: number, height: number, margin = 0.04) {
  const mx = box.w * margin;
  const my = box.h * margin;
  const left = Math.max(0, Math.floor((box.x - mx) * width));
  const top = Math.max(0, Math.floor((box.y - my) * height));
  const right = Math.min(width, Math.ceil((box.x + box.w + mx) * width));
  const bottom = Math.min(height, Math.ceil((box.y + box.h + my) * height));
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

export async function cutCrop(buffer: Buffer, rotation: number, box: Box) {
  const img = await oriented(buffer, rotation);
  const px = pixelBox(box, img.width, img.height);
  const cut = await sharp(img.data)
    .extract(px)
    .flatten({ background: "#ffffff" })
    .resize({ width: MAX_CROP_EDGE, height: MAX_CROP_EDGE, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  const thumb = await sharp(cut.data).resize({ width: 480, height: 480, fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
  return { data: cut.data, thumb, width: cut.info.width, height: cut.info.height, pixels: px, lowResolution: Math.max(px.width, px.height) < MIN_CROP_EDGE };
}

/** The whole photo a close-up was cut from, with the cut marked on it: what tells a margin note from a slip laid on the page. */
export async function cropContext(organizationId: string, itemId: string, crop: { sourceAssetId: string; sourceKind: string; box: unknown }): Promise<{ data: Buffer; width: number; height: number }> {
  const asset = await loadAsset(organizationId, itemId, crop.sourceAssetId);
  const file = sourceFileOf(asset, crop.sourceKind as SourceKind) ?? sourceFileOf(asset, defaultSourceKind(asset));
  if (!file) throw new AppError("CONFLICT", "אין קובץ מקור זמין לתמונה");
  const img = await oriented(await storage().getBuffer(file.key), asset.rotation);
  const page = await sharp(img.data).flatten({ background: "#ffffff" }).resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer({ resolveWithObject: true });
  const px = pixelBox(crop.box as Box, page.info.width, page.info.height);
  const mark = `<svg xmlns="http://www.w3.org/2000/svg" width="${page.info.width}" height="${page.info.height}"><rect x="${px.left}" y="${px.top}" width="${px.width}" height="${px.height}" fill="none" stroke="#ff1010" stroke-width="4"/></svg>`;
  const data = await sharp(page.data).composite([{ input: Buffer.from(mark), left: 0, top: 0 }]).jpeg({ quality: 88 }).toBuffer();
  return { data, width: page.info.width, height: page.info.height };
}

export interface CropSpec {
  organizationId: string;
  itemId: string;
  assetId: string;
  sourceKind: SourceKind;
  box: Box;
  kind: (typeof CROP_KINDS)[number];
  findingKey?: string | null;
  caption?: string | null;
  reason?: string | null;
  confidence?: string | null;
  forGallery: boolean;
  forDesign: boolean;
  source: "AI" | "MANUAL";
  runId?: string | null;
  createdById?: string | null;
}

async function loadAsset(organizationId: string, itemId: string, assetId: string): Promise<Asset> {
  const asset = await db.photoAsset.findFirst({ where: { id: assetId, organizationId, inventoryItemId: itemId, deletedAt: null }, include: { files: true } });
  if (!asset) throw notFound("תמונת המקור");
  return asset;
}

/** Cuts, stores and records one close-up. `id` reuses a row (re-cut after its borders moved). */
export async function makeCrop(spec: CropSpec, existing?: ItemCrop): Promise<ItemCrop> {
  const box = validBox(spec.box);
  if (!box) throw new AppError("VALIDATION", "גבולות החיתוך אינם תקינים (ערכים יחסיים 0-1 בתוך התמונה)");
  const asset = await loadAsset(spec.organizationId, spec.itemId, spec.assetId);
  const file = sourceFileOf(asset, spec.sourceKind) ?? sourceFileOf(asset, defaultSourceKind(asset));
  if (!file) throw new AppError("CONFLICT", "אין קובץ מקור זמין לתמונה");
  const cut = await cutCrop(await storage().getBuffer(file.key), asset.rotation, box);
  const id = existing?.id ?? randomUUID();
  const version = Date.now();
  const storageKey = keys.crop(spec.organizationId, id, version);
  const thumbKey = keys.cropThumb(spec.organizationId, id, version);
  await storage().putBuffer(storageKey, cut.data, "image/jpeg");
  await storage().putBuffer(thumbKey, cut.thumb, "image/webp");
  const data = {
    sourceAssetId: spec.assetId,
    sourceKind: file.kind,
    sourceFingerprint: sourceFingerprint(asset, file.kind),
    box: asJson(box),
    kind: spec.kind,
    findingKey: spec.findingKey ?? null,
    caption: spec.caption?.slice(0, 160) ?? null,
    reason: spec.reason?.slice(0, 300) ?? null,
    confidence: spec.confidence ?? null,
    forGallery: spec.forGallery,
    forDesign: spec.forDesign,
    storageKey,
    thumbKey,
    width: cut.width,
    height: cut.height,
    lowResolution: cut.lowResolution,
    source: spec.source,
    runId: spec.runId ?? null,
    removedAt: null,
    updatedAt: new Date(),
  };
  const row = existing
    ? await db.itemCrop.update({ where: { id }, data })
    : await db.itemCrop.create({ data: { id, organizationId: spec.organizationId, inventoryItemId: spec.itemId, aiBox: spec.source === "AI" ? asJson(box) : undefined, createdById: spec.createdById ?? null, ...data } });
  // the previous files are not referenced anywhere else
  if (existing) for (const k of [existing.storageKey, existing.thumbKey]) await storage().delete(k).catch(() => undefined);
  return row;
}

export function cropDto(c: ItemCrop & { sourceAsset?: Asset }) {
  const stale = c.sourceAsset ? sourceFingerprint(c.sourceAsset, c.sourceKind as SourceKind) !== c.sourceFingerprint : false;
  return {
    id: c.id,
    sourceAssetId: c.sourceAssetId,
    sourceKind: c.sourceKind,
    kind: c.kind,
    findingKey: c.findingKey,
    box: c.box as unknown as Box,
    aiBox: (c.aiBox as unknown as Box | null) ?? null,
    caption: c.caption,
    reason: c.reason,
    confidence: c.confidence,
    forGallery: c.forGallery,
    forDesign: c.forDesign,
    width: c.width,
    height: c.height,
    lowResolution: c.lowResolution,
    source: c.source,
    stale,
    url: `/api/crops/${c.id}/image?v=${c.updatedAt.getTime()}`,
    thumbUrl: `/api/crops/${c.id}/image?size=thumb&v=${c.updatedAt.getTime()}`,
  };
}
export type CropDto = ReturnType<typeof cropDto>;

async function cropOfUser(user: UserPrincipal, cropId: string) {
  const crop = await db.itemCrop.findFirst({ where: { id: cropId, organizationId: user.organizationId } });
  if (!crop) throw notFound("התקריב");
  return crop;
}

export const manualCropSchema = z.object({
  assetId: z.string().uuid(),
  box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
  kind: z.enum(CROP_KINDS).default("other"),
  caption: z.string().trim().max(160).nullable().default(null),
  forGallery: z.boolean().default(true),
  forDesign: z.boolean().default(false),
});

const touchCrops = (tx: Tx, organizationId: string, itemId: string) =>
  tx.itemAiState.upsert({ where: { inventoryItemId: itemId }, create: { inventoryItemId: itemId, organizationId, cropsTouchedAt: new Date(), designStale: "החיתוכים שונו" }, update: { cropsTouchedAt: new Date(), designStale: "החיתוכים שונו" } });

export async function createManualCrop(user: UserPrincipal, itemId: string, input: z.infer<typeof manualCropSchema>) {
  const asset = await loadAsset(user.organizationId, itemId, input.assetId);
  const crop = await makeCrop({ organizationId: user.organizationId, itemId, assetId: input.assetId, sourceKind: defaultSourceKind(asset), box: input.box, kind: input.kind, caption: input.caption, forGallery: input.forGallery, forDesign: input.forDesign, source: "MANUAL", createdById: user.userId });
  await touchCrops(db, user.organizationId, itemId);
  await audit(user, { action: "crop.created", entityType: "inventory", entityId: itemId, inventoryItemId: itemId, data: { cropId: crop.id, assetId: input.assetId } });
  return cropDto(crop);
}

export const cropPatchSchema = z.object({
  box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional(),
  caption: z.string().trim().max(160).nullable().optional(),
  forGallery: z.boolean().optional(),
  forDesign: z.boolean().optional(),
  /** "יצירה מחדש" from the current source with the same borders */
  recut: z.boolean().optional(),
});

export async function updateCrop(user: UserPrincipal, cropId: string, input: z.infer<typeof cropPatchSchema>) {
  const crop = await cropOfUser(user, cropId);
  let row = crop;
  if (input.box || input.recut) {
    const asset = await loadAsset(user.organizationId, crop.inventoryItemId, crop.sourceAssetId);
    const kind = input.box ? defaultSourceKind(asset) : (crop.sourceKind as SourceKind);
    row = await makeCrop(
      {
        organizationId: user.organizationId,
        itemId: crop.inventoryItemId,
        assetId: crop.sourceAssetId,
        sourceKind: kind,
        box: input.box ?? (crop.box as unknown as Box),
        kind: crop.kind as (typeof CROP_KINDS)[number],
        findingKey: crop.findingKey,
        caption: input.caption === undefined ? crop.caption : input.caption,
        reason: crop.reason,
        confidence: crop.confidence,
        forGallery: input.forGallery ?? crop.forGallery,
        forDesign: input.forDesign ?? crop.forDesign,
        source: input.box ? "MANUAL" : (crop.source as "AI" | "MANUAL"),
        runId: crop.runId,
      },
      crop,
    );
  } else {
    row = await db.itemCrop.update({ where: { id: crop.id }, data: { ...(input.caption !== undefined ? { caption: input.caption } : {}), ...(input.forGallery !== undefined ? { forGallery: input.forGallery } : {}), ...(input.forDesign !== undefined ? { forDesign: input.forDesign } : {}), updatedAt: new Date() } });
  }
  await touchCrops(db, user.organizationId, crop.inventoryItemId);
  await audit(user, { action: "crop.updated", entityType: "inventory", entityId: crop.inventoryItemId, inventoryItemId: crop.inventoryItemId, data: { cropId, changed: Object.keys(input) } });
  return cropDto(row);
}

/** Removed from the book (the row stays so the choice is not undone by a later analysis; the source is untouched). */
export async function removeCrop(user: UserPrincipal, cropId: string) {
  const crop = await cropOfUser(user, cropId);
  await db.$transaction(async (tx) => {
    await tx.itemCrop.update({ where: { id: cropId }, data: { removedAt: new Date() } });
    await tx.itemGalleryEntry.deleteMany({ where: { cropId } });
    await tx.lotDisplayCrop.deleteMany({ where: { cropId } });
    await touchCrops(tx, user.organizationId, crop.inventoryItemId);
    await audit(user, { action: "crop.removed", entityType: "inventory", entityId: crop.inventoryItemId, inventoryItemId: crop.inventoryItemId, data: { cropId } }, tx);
  });
}

export async function itemCrops(organizationId: string, itemId: string) {
  const rows = await db.itemCrop.findMany({ where: { organizationId, inventoryItemId: itemId, removedAt: null }, include: { sourceAsset: { include: { files: true } } }, orderBy: { createdAt: "asc" } });
  return rows.filter((r) => !r.sourceAsset.deletedAt).map(cropDto);
}

/** Best effort: a crop that cannot be cut is logged and skipped, never failing the analysis. */
export async function tryMakeCrop(spec: CropSpec): Promise<ItemCrop | null> {
  try {
    return await makeCrop(spec);
  } catch (err) {
    log.warn("crop failed", { itemId: spec.itemId, assetId: spec.assetId, err });
    return null;
  }
}
