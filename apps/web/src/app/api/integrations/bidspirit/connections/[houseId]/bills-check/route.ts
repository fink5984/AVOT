import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { checkUnrecordedWinners } from "@/server/bidspirit/bills-check";
import { assertHouse } from "@/server/auth/houses";

type Ctx = { params: Promise<{ houseId: string }> };

/** "which lots did Bidspirit sell that were not recorded here, and what state is the buyer's bill in" - reads only, then the answer is logged */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  const { houseId } = await params;
  assertHouse(user, houseId);
  return json(await checkUnrecordedWinners(user.organizationId, houseId));
});
