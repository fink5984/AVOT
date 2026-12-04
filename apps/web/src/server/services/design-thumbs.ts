import "server-only";
import sharp from "sharp";
import { db } from "../db";
import { log } from "../log";
import { keys, storage } from "../storage";

/*
 * The small copy of a designed cover that lists show (a final image is 3000x1800 and a few megabytes). Made with the
 * final image; for covers made before it, on the first time somebody looks.
 */

const WIDTH = 320;
const known = new Set<string>();
const making = new Map<string, Promise<void>>();
/* a page of the inventory asks for many at once, and each one holds a full-size image in memory */
const PARALLEL = 2;
let running = 0;
const waiting: (() => void)[] = [];

const small = (png: Buffer) => sharp(png).resize({ width: WIDTH, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();

async function save(thumbKey: string, png: Buffer) {
  await storage().putBuffer(thumbKey, await small(png), "image/webp");
  known.add(thumbKey);
}

async function readFinal(finalKey: string): Promise<Buffer> {
  const store = storage();
  try {
    return await store.getBuffer(finalKey);
  } catch (err) {
    // some S3-compatible reads fail the SDK's checksum check although the bytes are right: read as a browser would
    if (store.driver !== "s3") throw err;
    const res = await fetch(await store.readUrl(finalKey));
    if (!res.ok) throw err;
    return Buffer.from(await res.arrayBuffer());
  }
}

/** Right after a final image was stored. Never fails the render: a missing small copy is made when first asked for. */
export async function saveDesignThumb(finalKey: string, png: Buffer): Promise<void> {
  await save(keys.designThumb(finalKey), png).catch((err) => log.warn("design thumbnail not saved", { finalKey, err }));
}

/** The storage key of the small copy, making it first when there is none yet. */
export async function designThumbKey(finalKey: string): Promise<string> {
  const thumbKey = keys.designThumb(finalKey);
  if (known.has(thumbKey)) return thumbKey;
  if (await storage().exists(thumbKey)) {
    known.add(thumbKey);
    return thumbKey;
  }
  let job = making.get(thumbKey);
  if (!job) {
    job = (async () => {
      while (running >= PARALLEL) await new Promise<void>((r) => waiting.push(r));
      running++;
      try {
        await save(thumbKey, await readFinal(finalKey));
      } finally {
        running--;
        waiting.shift()?.();
      }
    })().finally(() => making.delete(thumbKey));
    making.set(thumbKey, job);
  }
  await job;
  return thumbKey;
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
