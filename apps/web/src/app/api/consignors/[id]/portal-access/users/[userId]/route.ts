import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { resetPortalUser, setPortalUserActive } from "@/server/services/consignor-access";

type Ctx = { params: Promise<{ id: string; userId: string }> };

/** disable (ends every session at once) / enable / reset (signs out everywhere + a new password link). */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorPortal.manage");
  const { id, userId } = await params;
  const { action } = await parseJson(req, z.object({ action: z.enum(["disable", "enable", "reset"]) }));
  if (action === "reset") return json(await resetPortalUser(user, id, userId));
  await setPortalUserActive(user, id, userId, action === "enable");
  return json({ ok: true });
});
