import sharp from "sharp";
import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { db } from "@/server/db";
import { notFound } from "@/server/errors";
import { storage } from "@/server/storage";
import { defaultSourceKind, sourceFileOf } from "@/server/services/crops";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string; assetId: string }> };

/** The source photo exactly in the coordinate space of a close-up box (EXIF + view rotation applied), screen sized. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  const { id, assetId } = await params;
  const asset = await db.photoAsset.findFirst({ where: { id: assetId, organizationId: user.organizationId, inventoryItemId: id, deletedAt: null }, include: { files: true } });
  const file = asset ? sourceFileOf(asset, defaultSourceKind(asset)) : null;
  if (!asset || !file) throw notFound("תמונת המקור");
  let buffer = await sharp(await storage().getBuffer(file.key)).rotate().toBuffer();
  if (asset.rotation) buffer = await sharp(buffer).rotate(asset.rotation).toBuffer();
  const jpg = await sharp(buffer).flatten({ background: "#ffffff" }).resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  return new Response(new Uint8Array(jpg), { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=300" } });
});
