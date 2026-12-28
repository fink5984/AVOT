import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { advanceMany } from "@/server/services/picking";

/** The picking / packing confirmation for several lots at once (all of one buyer): each moves one step. */
export const POST = route(async (req) => {
  const user = await authenticateUser(req, "pick.fulfil");
  const body = z.object({ purchaseIds: z.array(z.string().uuid()).min(1).max(100) }).parse(await req.json());
  return json(await advanceMany(user, body.purchaseIds));
});
