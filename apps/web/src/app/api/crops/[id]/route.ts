import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { cropPatchSchema, removeCrop, updateCrop } from "@/server/services/crops";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  return json(await updateCrop(user, (await params).id, await parseJson(req, cropPatchSchema)));
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  await removeCrop(user, (await params).id);
  return json({ ok: true });
});
