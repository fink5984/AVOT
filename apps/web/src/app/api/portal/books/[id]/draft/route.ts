import { authenticatePortal } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { rateLimit } from "@/server/rate-limit";
import { discardDraft, saveDraft, saveDraftSchema } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string }> };

/** Autosave of the consignor's draft (never the official text, never a request). */
export const PUT = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  rateLimit(`portal-draft:${p.userId}`, 240, 60 * 1000);
  const { id } = await params;
  return json(await saveDraft(p, id, await parseJson(req, saveDraftSchema)));
});

/** "חזרה לנוסח הרשמי": discards the draft. */
export const DELETE = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  const { id } = await params;
  await discardDraft(p, id);
  return json({ ok: true });
});
