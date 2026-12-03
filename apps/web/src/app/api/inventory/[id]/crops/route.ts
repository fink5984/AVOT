import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { createManualCrop, manualCropSchema } from "@/server/services/crops";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "catalogPrep.edit");
  return json(await createManualCrop(user, (await params).id, await parseJson(req, manualCropSchema)));
});
