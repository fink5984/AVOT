import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { getSettlement } from "@/server/finance/settlements";

export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "settlement.view");
  const id = z.string().uuid().parse((await params).id);
  return json(await getSettlement(user, id));
});
