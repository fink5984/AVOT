import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { addInfoToLot, lotAdditionSchema } from "@/server/services/lot-ai";

type Ctx = { params: Promise<{ id: string }> };

/**
 * "הוספת מידע ב-AI" to the shared text of a combined lot: a few minimal edits of the saved headline and description, applied
 * by the server (no model or provider in the request). Needs editing the lot and using the AI, like the creation of the text.
 */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "lot.edit");
  await authenticateUser(req, "ai.analyze");
  await authenticateUser(req, "ai.apply");
  return json(await addInfoToLot(user, (await params).id, await parseJson(req, lotAdditionSchema)));
});
