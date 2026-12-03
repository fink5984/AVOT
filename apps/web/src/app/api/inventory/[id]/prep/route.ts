import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { getCatalogPrep } from "@/server/services/catalog-prep";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.view");
  return json(await getCatalogPrep(user, (await params).id));
});
