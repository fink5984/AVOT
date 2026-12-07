import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { mfaSchema, submitMfa } from "@/server/bidspirit/connection";

type Ctx = { params: Promise<{ houseId: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  return json(await submitMfa(user, (await params).houseId, await parseJson(req, mfaSchema)));
});
