import { authenticatePortal } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { approveBook, approveBookSchema } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string }> };

/**
 * "אישור" by the consignor of the book as it is now (any consignor; the editors see who approved). A dedicated,
 * narrow route: it takes the consignor from the signed-in account, never from the request, and the service re-checks the
 * book's owner, the organization, the account, the setting, photography, AI activity and the draft / official versions.
 */
export const POST = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  const { id } = await params;
  return json(await approveBook(p, id, await parseJson(req, approveBookSchema)));
});
