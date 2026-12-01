import { z } from "zod";
import { authenticatePortal } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { submitDraft } from "@/server/services/consignor-portal";

type Ctx = { params: Promise<{ id: string }> };

/** "שליחת השינויים לאישור": freezes the saved draft into a request for the editors. */
export const POST = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  const { id } = await params;
  const { revision } = await parseJson(req, z.object({ revision: z.number().int().min(1) }));
  return json(await submitDraft(p, id, { revision }), { status: 201 });
});
