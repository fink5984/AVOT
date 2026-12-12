import { authenticateUser } from "@/server/auth/principal";
import { canUser } from "@/server/auth/permissions";
import { forbidden } from "@/server/errors";
import { json, parseJson, route } from "@/server/http";
import { actOnPriceSuggestion, priceSuggestionOfLot, suggestionActionSchema } from "@/server/services/price-suggestions";

type Ctx = { params: Promise<{ id: string }> };

/** Internal only, like the valuation: never part of any public or consignor view. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "valuation.view");
  return json(await priceSuggestionOfLot(user, (await params).id));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "valuation.view");
  const { id } = await params;
  const input = await parseJson(req, suggestionActionSchema);
  // picking it writes a price: the same right as any price change
  if (input.action !== "run" && !canUser(user, "lot.price.edit")) throw forbidden();
  return json(await actOnPriceSuggestion(user, id, input));
});
