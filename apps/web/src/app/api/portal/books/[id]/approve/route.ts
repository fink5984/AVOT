import { authenticatePortal } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { finalizeBook, finalizeSchema } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string }> };

/**
 * "אישור סופי" (ניהול עצמאי של תוכן קטלוגי): the consignor approves their own text, with no request to the staff. A dedicated,
 * narrow route: it takes the consignor from the signed-in account, never from the request, and the service re-checks the
 * book's owner, the organization, the account, the setting, photography, AI activity and the draft / official versions.
 */
export const POST = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  const { id } = await params;
  return json(await finalizeBook(p, id, await parseJson(req, finalizeSchema)));
});
