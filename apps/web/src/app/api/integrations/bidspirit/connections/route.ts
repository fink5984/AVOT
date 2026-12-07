import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { listConnections } from "@/server/bidspirit/connection";

export const GET = route(async (req) => {
  const user = await authenticateUser(req, "settings.manage");
  return json({ connections: await listConnections(user) });
});
