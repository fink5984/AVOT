import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { checkRemote } from "@/server/bidspirit/sync";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.check");
  return json(await checkRemote(user, (await params).id));
});
