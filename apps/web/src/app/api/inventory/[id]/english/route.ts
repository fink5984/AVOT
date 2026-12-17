import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { englishTextSchema, setItemEnglish } from "@/server/services/english-text";

/** save the English headline and description */
export const PUT = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.edit");
  return json(await setItemEnglish(user, (await params).id, await parseJson(req, englishTextSchema)));
});
