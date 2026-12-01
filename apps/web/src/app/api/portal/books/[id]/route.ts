import { authenticatePortal } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { getMyBook } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string }> };

/** One of the consignor's books (404 for any other book, whoever it belongs to). */
export const GET = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  const { id } = await params;
  return json(await getMyBook(p, id));
});
