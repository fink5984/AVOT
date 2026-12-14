import "server-only";
import { env } from "../env";
import { LocalStorage } from "./local";
import { S3Storage } from "./s3";
import type { ObjectStorage } from "./types";

export type { ObjectStorage } from "./types";

let instance: ObjectStorage | undefined;

export function storage(): ObjectStorage {
  if (instance) return instance;
  const e = env();
  instance =
    e.STORAGE_DRIVER === "s3"
      ? new S3Storage({
          endpoint: e.S3_ENDPOINT,
          region: e.S3_REGION,
          bucket: e.S3_BUCKET!,
          accessKeyId: e.S3_ACCESS_KEY_ID!,
          secretAccessKey: e.S3_SECRET_ACCESS_KEY!,
          forcePathStyle: e.S3_FORCE_PATH_STYLE,
        })
      : new LocalStorage(e.STORAGE_LOCAL_DIR);
  return instance;
}

/** Storage key layout. Opaque UUIDs only — no guessable or personal data in keys. */
export const keys = {
  original: (orgId: string, assetId: string, role: string, ext: string) =>
    `orgs/${orgId}/originals/${assetId}/${role.toLowerCase()}.${ext}`,
  thumb: (orgId: string, assetId: string) => `orgs/${orgId}/derived/${assetId}/thumb.webp`,
  preview: (orgId: string, assetId: string) => `orgs/${orgId}/derived/${assetId}/preview.jpg`,
  /** full-resolution processed image (rotated / background removed / cropped); never overwrites the original */
  processed: (orgId: string, assetId: string, ext: string) => `orgs/${orgId}/processed/${assetId}/book.${ext}`,
  /** the item with a transparent background, for the designed cover; the stamp says what it was made from */
  cutout: (orgId: string, assetId: string) => `orgs/${orgId}/processed/${assetId}/cutout.webp`,
  cutoutStamp: (orgId: string, assetId: string) => `orgs/${orgId}/processed/${assetId}/cutout.txt`,
  /** the model's mask of an object photo, per rotation: brush corrections reuse it without running the model again */
  objectMask: (orgId: string, assetId: string, rotation: number) => `orgs/${orgId}/processed/${assetId}/mask-v2-${rotation}.png`,
  export: (orgId: string, jobId: string) => `orgs/${orgId}/exports/${jobId}.zip`,
  /** a server-made close-up of a photo (the source is never modified) */
  crop: (orgId: string, cropId: string, version: number) => `orgs/${orgId}/crops/${cropId}/crop-${version}.jpg`,
  cropThumb: (orgId: string, cropId: string, version: number) => `orgs/${orgId}/crops/${cropId}/thumb-${version}.webp`,
  design: (orgId: string, designId: string, name: string) => `orgs/${orgId}/designs/${designId}/${name}.png`,
  designThumb: (pngKey: string) => pngKey.replace(/\.png$/, ".thumb.webp"),
  designScreen: (pngKey: string) => pngKey.replace(/\.png$/, ".screen.webp"),
};
