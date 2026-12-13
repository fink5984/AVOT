import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { cancelSettlement } from "@/server/finance/settlements";

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "settlement.approve");
  const id = z.string().uuid().parse((await params).id);
  const { reason } = await parseJson(req, z.object({ reason: z.string().max(500) }));
  return json(await cancelSettlement(user, id, reason));
});
