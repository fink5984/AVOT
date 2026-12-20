import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { recentDeliveries } from "@/server/bidspirit/webhook";

export const GET = route(async (req) => {
  const user = await authenticateUser(req, "settings.manage");
  return json({ deliveries: await recentDeliveries(user.organizationId) });
});
