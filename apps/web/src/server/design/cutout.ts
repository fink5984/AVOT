import "server-only";
import { parseProcessing } from "../services/derivatives";
import { keys, storage } from "../storage";
import { log } from "../log";
import { clearBackdrop } from "./mask";

/*
 * The book without any background, for the designed cover. Made from the processed catalog photo itself: its backdrop
 * is one flat colour that the processing put there, so it is cleared from the edges inwards. The geometry is exactly the
 * processed photo's, so areas marked on that photo (a title page, a gloss) fit. No generative step: pixels are only
 * kept or made transparent.
 */

const CUTOUT_VERSION = 4;

export interface CutoutSource {
  id: string;
  organizationId: string;
  processing: unknown;
  processedKey: string | null;
}

/** null when the photo has no removed background: the cover then uses the photo as it is. */
export async function cutoutOf(asset: CutoutSource): Promise<Buffer | null> {
  const processing = parseProcessing(asset.processing);
  if (!processing?.settings.removeBackground || !asset.processedKey) return null;
  const colour = /^#?([0-9a-f]{6})$/i.exec(processing.settings.background)?.[1] ?? "ffffff";
  const stamp = `${CUTOUT_VERSION}:${asset.processedKey}:${JSON.stringify(processing)}`;
  const store = storage();
  const key = keys.cutout(asset.organizationId, asset.id);
  const stampKey = keys.cutoutStamp(asset.organizationId, asset.id);
  const cached = await store.getBuffer(stampKey).then((b) => b.toString("utf8")).catch(() => null);
  if (cached === stamp) {
    const hit = await store.getBuffer(key).catch(() => null);
    if (hit) return hit;
  }
  try {
    const rgb: [number, number, number] = [parseInt(colour.slice(0, 2), 16), parseInt(colour.slice(2, 4), 16), parseInt(colour.slice(4, 6), 16)];
    const data = await clearBackdrop(await store.getBuffer(asset.processedKey), rgb);
    if (!data) return null;
    await store.putBuffer(key, data, "image/webp");
    await store.putBuffer(stampKey, Buffer.from(stamp, "utf8"), "text/plain");
    return data;
  } catch (err) {
    log.warn("cover cutout failed, using the photo as it is", { assetId: asset.id, err });
    return null;
  }
}
