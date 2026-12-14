import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { unlockPublishedLot, unlockSchema } from "@/server/services/publish-lock";

type Ctx = { params: Promise<{ id: string }> };

/** Opens a published (locked) lot for this person for a short while, by a manager's email and password. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.edit");
  const { id } = await params;
  return json(await unlockPublishedLot(user, id, await parseJson(req, unlockSchema)));
});
