import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { listDetailsVersions } from "@/server/services/item-versions";

type Ctx = { params: Promise<{ id: string }> };

/** "גרסאות הספר": every approved state and every replaced state, each with what differs from the current details. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.view");
  return json(await listDetailsVersions(user, (await params).id));
});
