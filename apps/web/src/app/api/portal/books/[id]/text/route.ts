import { authenticatePortal } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { rateLimit } from "@/server/rate-limit";
import { saveBookText, saveTextSchema } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string }> };

/** Autosave of the consignor's text: written straight into the book (it returns to review; every screen shows it at once). */
export const PUT = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  rateLimit(`portal-text:${p.userId}`, 240, 60 * 1000);
  const { id } = await params;
  return json(await saveBookText(p, id, await parseJson(req, saveTextSchema)));
});
