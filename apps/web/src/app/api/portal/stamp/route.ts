import { authenticatePortal } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { portalStamp } from "@/server/services/consignor-portal";

/** The small value the portal polls to learn that something changed on the staff's side (one book: ?book=<id>; none: all of the consignor's books). */
export const GET = route(async (req) => {
  const p = await authenticatePortal(req);
  const book = new URL(req.url).searchParams.get("book") ?? undefined;
  return json({ stamp: await portalStamp(p, book || undefined) });
});
