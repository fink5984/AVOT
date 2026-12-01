import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { itemConsignorChanges } from "@/server/services/consignor-changes";

type Ctx = { params: Promise<{ id: string }> };

/** The book's consignor proposals (open one + history). Reading changes nothing. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorChange.view");
  const { id } = await params;
  return json({ changes: await itemConsignorChanges(user, id) });
});
