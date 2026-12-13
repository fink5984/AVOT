import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { addAdjustment, adjustmentSchema } from "@/server/finance/settlements";

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "finance.correct");
  const id = z.string().uuid().parse((await params).id);
  return json(await addAdjustment(user, id, await parseJson(req, adjustmentSchema)));
});
