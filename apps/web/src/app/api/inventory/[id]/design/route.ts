import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { designEditSchema, designView, editDesign } from "@/server/services/designs";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.view");
  return json(await designView(user, (await params).id, null));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  return json(await editDesign(user, (await params).id, null, await parseJson(req, designEditSchema)));
});
