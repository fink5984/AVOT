import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { recordSettlementPayment, settlementPaymentSchema } from "@/server/finance/settlements";

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "settlement.pay");
  const id = z.string().uuid().parse((await params).id);
  return json(await recordSettlementPayment(user, id, await parseJson(req, settlementPaymentSchema)));
});
