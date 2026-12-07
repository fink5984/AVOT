import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { connectionInputSchema, disconnect, saveConnection } from "@/server/bidspirit/connection";

type Ctx = { params: Promise<{ houseId: string }> };

export const PUT = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  return json(await saveConnection(user, (await params).houseId, await parseJson(req, connectionInputSchema)));
});

/** Removes the stored credentials; the links and the history stay. */
export const DELETE = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  return json(await disconnect(user, (await params).houseId));
});
