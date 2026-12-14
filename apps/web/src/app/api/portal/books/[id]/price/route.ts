import { authenticatePortal } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { rateLimit } from "@/server/rate-limit";
import { myPriceSchema, setMyPrice } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string }> };

/** The consignor sets / changes / clears the starting price of their own book's lot (the history says it was them). */
export const PATCH = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  rateLimit(`portal-price:${p.userId}`, 60, 60 * 1000);
  const { id } = await params;
  return json(await setMyPrice(p, id, await parseJson(req, myPriceSchema)));
});
