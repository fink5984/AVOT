import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { deleteRequestSchema, moveBooksToBin } from "@/server/services/deletion";

/** Deleting books moves them to the recycle bin (restorable until the wait is over; see /api/inventory/bin). */
export const POST = route(async (req) => {
  const user = await authenticateUser(req, "inventory.delete");
  const { ids } = await parseJson(req, deleteRequestSchema);
  return json(await moveBooksToBin(user, ids));
});
