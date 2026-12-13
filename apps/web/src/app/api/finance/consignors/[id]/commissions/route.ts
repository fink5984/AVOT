import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { applyBulkCommission, bulkApplySchema } from "@/server/finance/commissions";

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "commission.edit");
  const id = z.string().uuid().parse((await params).id);
  return json(await applyBulkCommission(user, id, await parseJson(req, bulkApplySchema)));
});
