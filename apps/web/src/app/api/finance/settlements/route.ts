import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { generateSchema, generateSettlements, listSettlements, salesAwaitingSettlement, settlementFilterSchema } from "@/server/finance/settlements";
import { canUser } from "@/server/auth/permissions";

export const GET = route(async (req) => {
  const user = await authenticateUser(req, "settlement.view");
  const f = settlementFilterSchema.parse(Object.fromEntries([...new URL(req.url).searchParams].filter(([, v]) => v)));
  return json({ ...(await listSettlements(user, f)), awaiting: canUser(user, "settlement.approve") ? await salesAwaitingSettlement(user) : [] });
});

export const POST = route(async (req) => {
  const user = await authenticateUser(req, "settlement.approve");
  return json(await generateSettlements(user, await parseJson(req, generateSchema)));
});
