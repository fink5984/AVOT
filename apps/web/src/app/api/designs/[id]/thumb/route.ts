import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { db } from "@/server/db";
import { notFound } from "@/server/errors";
import { serveKey } from "@/server/services/asset-read";
import { designCopyKey } from "@/server/services/design-thumbs";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

/** The small copy of a book's designed cover, shown in lists to whoever sees the book's photos there. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalog.view");
  const design = await db.itemDesign.findFirst({ where: { id: (await params).id, organizationId: user.organizationId, lotId: null }, select: { finalKey: true } });
  if (!design?.finalKey) throw notFound("התמונה");
  return serveKey(await designCopyKey(design.finalKey, "thumb"), "image/webp");
});
