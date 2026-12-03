import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { db } from "@/server/db";
import { cropPatchSchema, removeCrop, updateCrop } from "@/server/services/crops";
import { refreshPreviewsOfCrop } from "@/server/services/designs";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  const { id } = await params;
  const crop = await updateCrop(user, id, await parseJson(req, cropPatchSchema));
  const row = await db.itemCrop.findUniqueOrThrow({ where: { id }, select: { inventoryItemId: true } });
  await refreshPreviewsOfCrop(user.organizationId, row.inventoryItemId, id, user.userId);
  return json(crop);
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  await removeCrop(user, (await params).id);
  return json({ ok: true });
});
