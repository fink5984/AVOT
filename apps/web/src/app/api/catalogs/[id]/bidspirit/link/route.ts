import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { linkSale, linkSchema, unlinkSale } from "@/server/bidspirit/sales";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  await linkSale(user, (await params).id, await parseJson(req, linkSchema));
  return json({ ok: true });
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  await unlinkSale(user, (await params).id);
  return json({ ok: true });
});
