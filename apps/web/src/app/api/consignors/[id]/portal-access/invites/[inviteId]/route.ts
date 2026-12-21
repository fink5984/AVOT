import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { renewPortalInvite, revokePortalInvite, setPortalInviteReadOnly } from "@/server/services/consignor-access";

type Ctx = { params: Promise<{ id: string; inviteId: string }> };

/** renew = a new link (the old one stops working); revoke = withdraw the invitation; readOnly / editing = the kind of the account it will make. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorPortal.manage");
  const { id, inviteId } = await params;
  const { action } = await parseJson(req, z.object({ action: z.enum(["renew", "revoke", "readOnly", "editing"]) }));
  if (action === "renew") return json(await renewPortalInvite(user, id, inviteId));
  if (action === "readOnly" || action === "editing") {
    await setPortalInviteReadOnly(user, id, inviteId, action === "readOnly");
    return json({ ok: true });
  }
  await revokePortalInvite(user, id, inviteId);
  return json({ ok: true });
});
