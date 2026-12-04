import "server-only";
import sharp from "sharp";
import { db } from "../db";
import { log } from "../log";
import { keys, storage } from "../storage";

/*
 * Light copies of a designed cover. The stored image is a 3000x1800 PNG of a few megabytes - right for downloading and
 * print, slow to open on a phone: screens get a copy the size they can show, lists a small one. Made when the image is
 * rendered; for images made before that, the first time somebody looks.
 */

export type CopySize = "thumb" | "screen";
const SIZES: Record<CopySize, { width: number; quality: number; key: (pngKey: string) => string }> = {
  thumb: { width: 320, quality: 82, key: keys.designThumb },
  screen: { width: 1600, quality: 88, key: keys.designScreen },
};
const known = new Set<string>();
const making = new Map<string, Promise<void>>();
/* a page of the inventory asks for many at once, and each one holds a full-size image in memory */
const PARALLEL = 2;
let running = 0;
const waiting: (() => void)[] = [];

async function save(pngKey: string, png: Buffer, size: CopySize) {
  const { width, quality, key } = SIZES[size];
  await storage().putBuffer(key(pngKey), await sharp(png).resize({ width, withoutEnlargement: true }).webp({ quality }).toBuffer(), "image/webp");
  known.add(key(pngKey));
}

async function readImage(pngKey: string): Promise<Buffer> {
  const store = storage();
  try {
    return await store.getBuffer(pngKey);
  } catch (err) {
    // some S3-compatible reads fail the SDK's checksum check although the bytes are right: read as a browser would
    if (store.driver !== "s3") throw err;
    const res = await fetch(await store.readUrl(pngKey));
    if (!res.ok) throw err;
    return Buffer.from(await res.arrayBuffer());
  }
}

/** Right after an image was stored. Never fails the render: a missing copy is made when first asked for. */
export async function saveDesignCopies(pngKey: string, png: Buffer, sizes: CopySize[]): Promise<void> {
  for (const size of sizes) await save(pngKey, png, size).catch((err) => log.warn("design copy not saved", { pngKey, size, err }));
}

/** Removes the copies of an image that is itself being removed. */
export async function deleteDesignCopies(pngKey: string): Promise<void> {
  for (const { key } of Object.values(SIZES)) {
    known.delete(key(pngKey));
    await storage().delete(key(pngKey)).catch(() => undefined);
  }
}

/** The storage key of a light copy, making it first when there is none yet. */
export async function designCopyKey(pngKey: string, size: CopySize): Promise<string> {
  const copyKey = SIZES[size].key(pngKey);
  if (known.has(copyKey)) return copyKey;
  if (await storage().exists(copyKey)) {
    known.add(copyKey);
    return copyKey;
  }
  let job = making.get(copyKey);
  if (!job) {
    job = (async () => {
      while (running >= PARALLEL) await new Promise<void>((r) => waiting.push(r));
      running++;
      try {
        await save(pngKey, await readImage(pngKey), size);
      } finally {
        running--;
        waiting.shift()?.();
      }
    })().finally(() => making.delete(copyKey));
    making.set(copyKey, job);
  }
  await job;
  return copyKey;
}

/**
 * The designed cover each of these books shows in a list: its own (not a lot's), unless the plain photo was chosen or
 * the design waits for a correction.
 */
export async function designThumbUrls(organizationId: string, itemIds: string[]): Promise<Map<string, string>> {
  const rows = await db.itemDesign.findMany({
    where: { organizationId, inventoryItemId: { in: itemIds }, lotId: null, finalKey: { not: null }, plainChosen: false, status: { not: "BLOCKED" } },
    select: { id: true, inventoryItemId: true, plan: true, renderedAt: true },
  });
  return new Map(rows.filter((d) => (d.plan as { family?: string } | null)?.family !== "plain").map((d) => [d.inventoryItemId, `/api/designs/${d.id}/thumb?v=${d.renderedAt?.getTime() ?? 0}`]));
}
