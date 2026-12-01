import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { renewPortalInvite, revokePortalInvite } from "@/server/services/consignor-access";

type Ctx = { params: Promise<{ id: string; inviteId: string }> };

/** renew = a new link (the old one stops working); revoke = withdraw the invitation. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorPortal.manage");
  const { id, inviteId } = await params;
  const { action } = await parseJson(req, z.object({ action: z.enum(["renew", "revoke"]) }));
  if (action === "renew") return json(await renewPortalInvite(user, id, inviteId));
  await revokePortalInvite(user, id, inviteId);
  return json({ ok: true });
});
