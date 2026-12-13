import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { catalogFinanceStatus, lockCatalogTerms, unlockCatalogTerms } from "@/server/finance/lots";

export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "commission.view");
  const id = z.string().uuid().parse((await params).id);
  return json(await catalogFinanceStatus(user, id));
});

/** "פרסום סופי": refused while a lot has a financial problem */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "commission.edit");
  const id = z.string().uuid().parse((await params).id);
  return json(await lockCatalogTerms(user, id));
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "finance.correct");
  const id = z.string().uuid().parse((await params).id);
  const { reason } = await parseJson(req, z.object({ reason: z.string().max(500) }));
  return json(await unlockCatalogTerms(user, id, reason));
});
