"use client";

import { DEFAULT_PROCESSING, type ProcessingSettings } from "@avot/shared";
import { outbox, sha256Hex } from "./outbox";
import { uploader } from "./uploader";

/*
 * Photos of an object (silver, Judaica) added from the item's own page: chosen, dragged in or taken with the phone.
 * They go through the same durable upload queue as camera shots and wait; the background is removed after "finish item".
 */
export const OBJECT_ACCEPT = "image/jpeg,image/png,image/webp";

/** phone photos are turned by their own EXIF, unlike the overhead camera of books */
const SETTINGS: ProcessingSettings = { ...DEFAULT_PROCESSING, method: "object", rotation: 0, autoDeskew: false, marginPct: 5 };

export interface ObjectUploadTarget {
  userId: string;
  /** a catalog lot or an inventory item */
  lotId: string;
  catalogId: string;
  label: string;
}

/** Saves the pictures locally and starts uploading them. Returns how many went in and the names that did not. */
export async function addObjectPhotos(list: FileList | File[] | null, target: ObjectUploadTarget): Promise<{ added: number; skipped: string[] }> {
  const files = [...(list ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const skipped: string[] = [];
  let added = 0;
  const now = Date.now();
  for (const [i, f] of files.entries()) {
    try {
      if (!OBJECT_ACCEPT.split(",").includes(f.type)) throw new Error("unsupported");
      const bmp = await createImageBitmap(f);
      const size = { width: bmp.width, height: bmp.height };
      bmp.close();
      await outbox.put({
        captureId: crypto.randomUUID(),
        userId: target.userId,
        lotId: target.lotId,
        catalogId: target.catalogId,
        category: "EXTERIOR",
        lotLabel: target.label,
        source: "IMPORT",
        capturedAt: new Date(f.lastModified || now).toISOString(),
        exif: { importedFrom: f.name },
        processing: SETTINGS,
        files: [{ role: "PRIMARY", blob: f, mimeType: f.type, filename: f.name, sizeBytes: f.size, sha256: await sha256Hex(f), ...size }],
        stage: "SAVED_LOCAL",
        attempts: 0,
        nextAttemptAt: 0,
        createdAt: now + i,
      });
      added++;
    } catch {
      skipped.push(f.name);
    }
  }
  uploader.kick();
  return { added, skipped };
}
