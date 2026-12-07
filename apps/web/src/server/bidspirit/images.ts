import "server-only";
import sharp from "sharp";
import { storage } from "../storage";
import { PlatformError } from "./platform";
import type { PictureRef } from "./mapper";

/*
 * The JPEG that is sent: the EXIF orientation is baked into the pixels, then AVOT's own view rotation, a white ground
 * behind transparency, and a size the platform's own interface would also reduce to. The stored files are not touched.
 */

export const MAX_SIDE = 2400;

export async function toUploadJpeg(input: Buffer, rotation: number, maxSide = MAX_SIDE): Promise<Buffer> {
  const upright = await sharp(input, { failOn: "error" }).rotate().toBuffer();
  const turned = rotation ? await sharp(upright).rotate(rotation).toBuffer() : upright;
  return sharp(turned)
    .flatten({ background: "#ffffff" })
    .resize({ width: maxSide, height: maxSide, fit: "inside", withoutEnlargement: true })
    .keepIccProfile()
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

export async function renderPicture(ref: PictureRef): Promise<Buffer> {
  let raw: Buffer;
  try {
    raw = await storage().getBuffer(ref.storageKey);
  } catch {
    throw new PlatformError("rejected", `קובץ התמונה לא נקרא מהאחסון: ${ref.label}`, { operation: "uploadImage" });
  }
  try {
    return await toUploadJpeg(raw, ref.rotation);
  } catch {
    throw new PlatformError("rejected", `קובץ התמונה פגום: ${ref.label}`, { operation: "uploadImage" });
  }
}
