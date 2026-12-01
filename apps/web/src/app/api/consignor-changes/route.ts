import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { listConsignorChanges, listSchema } from "@/server/services/consignor-changes";

/** "עדכוני מפקידים": every consignor proposal, filtered. */
export const GET = route(async (req) => {
  const user = await authenticateUser(req, "consignorChange.view");
  const params = Object.fromEntries(new URL(req.url).searchParams);
  return json(await listConsignorChanges(user, listSchema.parse(params)));
});
