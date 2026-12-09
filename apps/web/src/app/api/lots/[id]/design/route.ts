import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { db } from "@/server/db";
import { notFound } from "@/server/errors";
import { designEditSchema, designView, editDesign, tryLead } from "@/server/services/designs";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

const lotItem = async (organizationId: string, lotId: string) => {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId }, select: { inventoryItemId: true } });
  if (!lot) throw notFound("הפריט בקטלוג");
  return lot.inventoryItemId;
};

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalog.view");
  const { id } = await params;
  return json(await designView(user, await lotItem(user.organizationId, id), id));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  const { id } = await params;
  const input = await parseJson(req, designEditSchema);
  const itemId = await lotItem(user.organizationId, id);
  return json(input.action === "trylead" ? await tryLead(user, itemId, id, input) : await editDesign(user, itemId, id, input));
});
