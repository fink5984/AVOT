import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { releaseMany } from "@/server/services/sales";

const schema = z.object({ purchaseIds: z.array(z.string().uuid()).min(1).max(500), includeUnpaid: z.boolean().default(false) });

/** "send all to picking": the fully paid ones, and the unpaid ones only when asked for (the unpaid permission is checked per purchase) */
export const POST = route(async (req) => {
  const user = await authenticateUser(req, "pick.release");
  const body = await parseJson(req, schema);
  return json(await releaseMany(user, body.purchaseIds, { includeUnpaid: body.includeUnpaid }));
});
