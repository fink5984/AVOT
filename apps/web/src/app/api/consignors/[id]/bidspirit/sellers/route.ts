import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { houseSellers } from "@/server/bidspirit/sellers";

export const GET = route(async (req) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  return json({ sellers: await houseSellers(user, new URL(req.url).searchParams.get("houseId") ?? "") });
});
