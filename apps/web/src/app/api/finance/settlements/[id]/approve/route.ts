import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { approveSettlement } from "@/server/finance/settlements";

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "settlement.approve");
  const id = z.string().uuid().parse((await params).id);
  const { version } = await parseJson(req, z.object({ version: z.number().int() }));
  return json(await approveSettlement(user, id, version));
});
