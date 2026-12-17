import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { englishTextSchema, setLotEnglish } from "@/server/services/english-text";

/** save the English headline and description */
export const PUT = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "lot.edit");
  return json(await setLotEnglish(user, (await params).id, await parseJson(req, englishTextSchema)));
});
