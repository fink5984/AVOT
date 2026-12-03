import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { db } from "@/server/db";
import { notFound } from "@/server/errors";
import { serveKey } from "@/server/services/asset-read";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

/** The close-up file (?size=thumb for the small one), only within the caller's organization. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "photo.download");
  const crop = await db.itemCrop.findFirst({ where: { id: (await params).id, organizationId: user.organizationId } });
  if (!crop) throw notFound("התקריב");
  const thumb = new URL(req.url).searchParams.get("size") === "thumb";
  return serveKey(thumb ? crop.thumbKey : crop.storageKey, thumb ? "image/webp" : "image/jpeg");
});
