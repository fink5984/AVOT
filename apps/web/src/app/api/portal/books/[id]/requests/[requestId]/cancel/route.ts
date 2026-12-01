import { authenticatePortal } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { cancelRequest } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string; requestId: string }> };

/** Withdraws a request nobody started handling; its text becomes an editable draft again. */
export const POST = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  const { id, requestId } = await params;
  await cancelRequest(p, id, requestId);
  return json({ ok: true });
});
