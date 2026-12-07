import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { startSchema, startSync } from "@/server/bidspirit/sync";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  return json(await startSync(user, (await params).id, await parseJson(req, startSchema)));
});
