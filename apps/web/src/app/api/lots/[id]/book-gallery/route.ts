import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { db } from "@/server/db";
import { notFound } from "@/server/errors";
import { assertHouse } from "@/server/auth/houses";
import { applyBookGalleryToLot, effectiveLotGallery } from "@/server/services/gallery";

type Ctx = { params: Promise<{ id: string }> };

const check = async (user: Awaited<ReturnType<typeof authenticateUser>>, id: string) => {
  const lot = await db.lot.findFirst({ where: { id, organizationId: user.organizationId }, select: { catalog: { select: { auctionHouseId: true } } } });
  if (!lot) throw notFound("הפריט בקטלוג");
  assertHouse(user, lot.catalog.auctionHouseId);
};

/** What the lot publishes now: its own choices, else the book's gallery, else every photo. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalog.view");
  const { id } = await params;
  await check(user, id);
  return json(await effectiveLotGallery(id));
});

/** Copies the book's gallery into the lot's own choices. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  const { id } = await params;
  await check(user, id);
  return json(await applyBookGalleryToLot(user, id));
});
