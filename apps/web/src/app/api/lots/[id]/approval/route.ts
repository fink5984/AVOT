import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { lotApprovalSchema, setLotApproval } from "@/server/services/lot-approval";

type Ctx = { params: Promise<{ id: string }> };

/** Approves the details of a combined lot, or cancels the approval. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "item.review.approve");
  return json(await setLotApproval(user, (await params).id, await parseJson(req, lotApprovalSchema)));
});
