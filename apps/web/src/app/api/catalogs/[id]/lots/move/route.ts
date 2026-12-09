import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { moveLotInCatalog } from "@/server/services/lot-order";

const schema = z.object({ lotId: z.string().uuid(), toNumber: z.number().int().min(1).max(99999), expectedNumber: z.number().int().min(1).max(99999) });

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "lot.edit");
  const { id } = await params;
  const body = await parseJson(req, schema);
  return json(await moveLotInCatalog(user, id, body.lotId, body.toNumber, body.expectedNumber));
});
