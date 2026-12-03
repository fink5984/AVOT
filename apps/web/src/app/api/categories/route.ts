import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { categoryInputSchema, createCategory, listCategories } from "@/server/services/categories";

export const GET = route(async (req) => {
  const user = await authenticateUser(req, "inventory.view");
  return json(await listCategories(user.organizationId));
});

export const POST = route(async (req) => {
  const user = await authenticateUser(req, "category.manage");
  return json(await createCategory(user, await parseJson(req, categoryInputSchema)));
});
