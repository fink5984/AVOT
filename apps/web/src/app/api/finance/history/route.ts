import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { financeHistory } from "@/server/finance/commissions";

const query = z.object({ consignorId: z.string().uuid(), inventoryItemId: z.string().uuid(), settlementId: z.string().uuid(), page: z.coerce.number().int().min(1) }).partial();

export const GET = route(async (req) => {
  const user = await authenticateUser(req);
  return json(await financeHistory(user, query.parse(Object.fromEntries(new URL(req.url).searchParams))));
});
