import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { consignorSellers, sellerAction, sellerActionSchema } from "@/server/bidspirit/sellers";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignor.view");
  return json(await consignorSellers(user, (await params).id));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  await sellerAction(user, (await params).id, await parseJson(req, sellerActionSchema));
  return json({ ok: true });
});
