import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { setLotHidden } from "@/server/services/lots";

/** hide this lot in the sale / show it again */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "lot.edit");
  return json(await setLotHidden(user, (await params).id, (await parseJson(req, z.object({ hidden: z.boolean() }))).hidden));
});
