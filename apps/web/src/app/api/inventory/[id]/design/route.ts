import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { designEditSchema, designView, editDesign, tryLead } from "@/server/services/designs";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.view");
  return json(await designView(user, (await params).id, null));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  const input = await parseJson(req, designEditSchema);
  const id = (await params).id;
  return json(input.action === "trylead" ? await tryLead(user, id, null, input) : await editDesign(user, id, null, input));
});
