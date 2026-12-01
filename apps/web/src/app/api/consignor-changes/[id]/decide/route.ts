import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { decide, decideSchema } from "@/server/services/consignor-changes";

type Ctx = { params: Promise<{ id: string }> };

/** Approve (all / per field / after editing) or reject. The only path that turns a proposal into official text. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorChange.decide");
  const { id } = await params;
  return json(await decide(user, id, await parseJson(req, decideSchema)));
});
