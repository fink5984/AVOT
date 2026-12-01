import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { startHandling } from "@/server/services/consignor-changes";

type Ctx = { params: Promise<{ id: string }> };

/** "התחלת טיפול" (explicit; opening the request is not handling it). */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorChange.decide");
  const { id } = await params;
  return json(await startHandling(user, id));
});
