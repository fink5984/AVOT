import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { designEditSchema, designView, editDesign, lotForBookCover, tryLead } from "@/server/services/designs";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.view");
  const id = (await params).id;
  return json(await designView(user, id, await lotForBookCover(user.organizationId, id)));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  const input = await parseJson(req, designEditSchema);
  const id = (await params).id;
  const lotId = await lotForBookCover(user.organizationId, id);
  return json(input.action === "trylead" ? await tryLead(user, id, lotId, input) : await editDesign(user, id, lotId, input));
});
