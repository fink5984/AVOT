import { authenticateUser } from "@/server/auth/principal";
import { can } from "@/server/auth/permissions";
import { forbidden } from "@/server/errors";
import { json, parseJson, route } from "@/server/http";
import { approveChat, chatApproveSchema } from "@/server/services/description-chat";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.edit");
  if (!can(user.role, "ai.analyze")) throw forbidden();
  const { turnId } = await parseJson(req, chatApproveSchema);
  return json(await approveChat(user, (await params).id, turnId));
});
