import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { mockAction, mockActionSchema, mockView } from "@/server/bidspirit/connection";

type Ctx = { params: Promise<{ houseId: string }> };

/** The controls of the simulator. They never reach a real server. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  return json(await mockView(user, (await params).houseId));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  return json(await mockAction(user, (await params).houseId, await parseJson(req, mockActionSchema)));
});
