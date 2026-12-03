import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { db } from "@/server/db";
import { notFound } from "@/server/errors";
import { assertHouse } from "@/server/auth/houses";
import { serveKey } from "@/server/services/asset-read";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

/** Preview or final cover image of a design of the caller's organization (and house). */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "photo.download");
  const design = await db.itemDesign.findFirst({ where: { id: (await params).id, organizationId: user.organizationId }, include: { lot: { select: { catalog: { select: { auctionHouseId: true } } } } } });
  if (!design) throw notFound("העיצוב");
  if (design.lot) assertHouse(user, design.lot.catalog.auctionHouseId);
  const url = new URL(req.url);
  const key = url.searchParams.get("kind") === "final" ? design.finalKey : design.previewKey;
  if (!key) throw notFound("התמונה");
  return serveKey(key, "image/png", url.searchParams.get("download") === "1" ? `cover-${design.id.slice(0, 8)}.png` : undefined);
});
