import { authenticatePortal } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { rateLimit } from "@/server/rate-limit";
import { changeOwnPassword, passwordChangeSchema } from "@/server/services/consignor-portal";

/** "שינוי סיסמה" in the portal (the current password is required). */
export const POST = route(async (req) => {
  const p = await authenticatePortal(req, { allowReadOnlyWrite: true });
  rateLimit(`portal-password:${p.userId}`, 10, 15 * 60 * 1000);
  await changeOwnPassword(p, await parseJson(req, passwordChangeSchema));
  return json({ ok: true });
});
