import "server-only";
import sharp from "sharp";
import type { PhotoProcessing } from "@avot/shared";
import { parseProcessing, processingFingerprint } from "../services/derivatives";
import { keys, storage } from "../storage";
import { processBook } from "../services/book-image";
import { log } from "../log";
import { keepItemOnly } from "./mask";

/*
 * The book without any background, for the designed cover: the same green screen keying as the catalog photo (same
 * settings and a person's manual corrections), only with a transparent backdrop instead of a colour. Made from the
 * original photo, cached beside the processed file. No generative step: pixels are only kept or made transparent.
 */

/** large enough that one page cut out of a two-page photo is still sharp */
const MAX_EDGE = 2600;
const CUTOUT_VERSION = 3;
export interface CutoutSource {
  id: string;
  organizationId: string;
  processing: unknown;
  files: { role: string; uploadStatus: string; storageKey: string }[];
}

/** null when the photo has no background to remove, or the detection is not trusted: the cover then uses the photo. */
export async function cutoutOf(asset: CutoutSource): Promise<Buffer | null> {
  const processing = parseProcessing(asset.processing);
  const primary = asset.files.find((f) => f.role === "PRIMARY" && f.uploadStatus === "VERIFIED");
  if (!processing || !primary || !processing.settings.removeBackground) return null;
  const transparent: PhotoProcessing = { ...processing, settings: { ...processing.settings, background: "transparent" } };
  const stamp = `${CUTOUT_VERSION}:${processingFingerprint(transparent)}:${primary.storageKey}`;
  const store = storage();
  const key = keys.cutout(asset.organizationId, asset.id);
  const stampKey = keys.cutoutStamp(asset.organizationId, asset.id);
  const cached = await store.getBuffer(stampKey).then((b) => b.toString("utf8")).catch(() => null);
  if (cached === stamp) {
    const hit = await store.getBuffer(key).catch(() => null);
    if (hit) return hit;
  }
  try {
    const book = await processBook(await store.getBuffer(primary.storageKey), transparent, "full");
    if (book.status !== "DONE" || !book.hasAlpha) return null;
    const data = await sharp(await keepItemOnly(book.data)).resize({ width: MAX_EDGE, height: MAX_EDGE, fit: "inside", withoutEnlargement: true }).webp({ quality: 92, alphaQuality: 100 }).toBuffer();
    await store.putBuffer(key, data, "image/webp");
    await store.putBuffer(stampKey, Buffer.from(stamp, "utf8"), "text/plain");
    return data;
  } catch (err) {
    log.warn("cover cutout failed, using the photo as it is", { assetId: asset.id, err });
    return null;
  }
}
