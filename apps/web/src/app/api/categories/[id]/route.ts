import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { categoryPatchSchema, updateCategory } from "@/server/services/categories";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "category.manage");
  return json(await updateCategory(user, (await params).id, await parseJson(req, categoryPatchSchema)));
});
