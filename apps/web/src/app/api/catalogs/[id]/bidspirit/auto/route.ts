import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { setAutoSync } from "@/server/bidspirit/auto";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  const { on } = await parseJson(req, z.object({ on: z.boolean() }));
  await setAutoSync(user, (await params).id, on);
  return json({ ok: true });
});
