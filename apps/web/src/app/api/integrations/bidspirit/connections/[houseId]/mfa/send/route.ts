import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { sendMfaCode } from "@/server/bidspirit/connection";

type Ctx = { params: Promise<{ houseId: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  return json(await sendMfaCode(user, (await params).houseId));
});
