import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { itemCategoriesSchema, setItemCategories } from "@/server/services/categories";

type Ctx = { params: Promise<{ id: string }> };

export const PUT = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  return json(await setItemCategories(user, (await params).id, await parseJson(req, itemCategoriesSchema)));
});
