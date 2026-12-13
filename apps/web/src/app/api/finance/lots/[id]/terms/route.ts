import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { getLotTerms, lotTermsSchema, setLotTerms } from "@/server/finance/lots";

export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "commission.view");
  const id = z.string().uuid().parse((await params).id);
  return json(await getLotTerms(user, id));
});

export const PUT = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "commission.edit");
  const id = z.string().uuid().parse((await params).id);
  return json(await setLotTerms(user, id, await parseJson(req, lotTermsSchema)));
});
