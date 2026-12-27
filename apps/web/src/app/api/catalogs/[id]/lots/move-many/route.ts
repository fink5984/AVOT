import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { moveLotsInCatalog } from "@/server/services/lot-order";
import { settleThenSync } from "@/server/bidspirit/auto";

const schema = z.object({
  lots: z.array(z.object({ lotId: z.string().uuid(), number: z.number().int().min(1).max(99999) })).min(1).max(500),
  toNumber: z.number().int().min(1).max(99999),
});

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "lot.edit");
  const { id } = await params;
  const body = await parseJson(req, schema);
  const moved = await moveLotsInCatalog(user, id, body.lots.map((l) => ({ lotId: l.lotId, number: l.number })), body.toNumber);
  // like a drag: the new numbers go to the auction site once the changes have stopped
  settleThenSync(id);
  return json(moved);
});
