import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { advanceFulfilment } from "@/server/services/picking";

/** The picking tag of a sold lot was clicked: picked (taken off the shelf) or, when all are picked, packed - without the handheld. */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "pick.fulfil");
  return json(await advanceFulfilment(user, (await params).id));
});
