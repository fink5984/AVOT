import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { gallerySaveSchema, resetItemGallery, saveItemGallery } from "@/server/services/gallery";

type Ctx = { params: Promise<{ id: string }> };

export const PUT = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  return json(await saveItemGallery(user, (await params).id, await parseJson(req, gallerySaveSchema)));
});

/** "איפוס לבחירת ה-AI" */
export const DELETE = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  return json(await resetItemGallery(user, (await params).id));
});
