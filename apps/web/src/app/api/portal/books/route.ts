import { authenticatePortal } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { listMyBooks } from "@/server/services/consignor-portal";

/** "הספרים שלי": only the signed-in consignor's books, only portal fields. */
export const GET = route(async (req) => {
  const p = await authenticatePortal(req);
  const url = new URL(req.url);
  return json(await listMyBooks(p, { q: url.searchParams.get("q") ?? undefined, page: Number(url.searchParams.get("page") ?? 1) || 1 }));
});
