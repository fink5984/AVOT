import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { createSale, createSaleSchema } from "@/server/bidspirit/sales";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  await createSale(user, (await params).id, await parseJson(req, createSaleSchema));
  return json({ ok: true });
});
