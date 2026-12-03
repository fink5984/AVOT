import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { canUser } from "@/server/auth/permissions";
import { forbidden } from "@/server/errors";
import { adoptRecommendedPrice, estimateCombinedLot, lotValuation } from "@/server/services/valuations";

type Ctx = { params: Promise<{ id: string }> };

/** The internal estimate next to the lot's starting price. Never part of any public or consignor view. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "valuation.view");
  return json(await lotValuation(user, (await params).id));
});

const schema = z.discriminatedUnion("action", [z.object({ action: z.literal("adopt"), valuationId: z.string().uuid(), expectedVersion: z.number().int().min(0) }), z.object({ action: z.literal("estimate") })]);

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "valuation.view");
  const { id } = await params;
  const input = await parseJson(req, schema);
  if (input.action === "estimate") return json(await estimateCombinedLot(user, id));
  // writing a price needs the same right as any price change
  if (!canUser(user, "lot.price.edit")) throw forbidden();
  return json(await adoptRecommendedPrice(user, id, input.valuationId, input.expectedVersion));
});
