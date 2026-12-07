import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { setWrites, writesSchema } from "@/server/bidspirit/connection";

type Ctx = { params: Promise<{ houseId: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  return json(await setWrites(user, (await params).houseId, await parseJson(req, writesSchema)));
});
