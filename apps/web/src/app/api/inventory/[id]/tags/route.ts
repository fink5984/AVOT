import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { itemTagsSchema, setItemTags } from "@/server/bidspirit/item-tags";

type Ctx = { params: Promise<{ id: string }> };

export const PUT = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  return json(await setItemTags(user, (await params).id, await parseJson(req, itemTagsSchema)));
});
