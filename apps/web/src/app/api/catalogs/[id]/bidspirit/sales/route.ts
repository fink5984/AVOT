import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { remoteSales } from "@/server/bidspirit/sales";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  return json({ sales: await remoteSales(user, (await params).id) });
});
