import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { createPortalInvite, listPortalAccess, portalInviteSchema } from "@/server/services/consignor-access";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorPortal.manage");
  const { id } = await params;
  return json(await listPortalAccess(user, id));
});

/** "יצירת משתמש למפקיד": returns the invitation link to copy (no password is ever sent). */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorPortal.manage");
  const { id } = await params;
  return json(await createPortalInvite(user, id, await parseJson(req, portalInviteSchema)), { status: 201 });
});
