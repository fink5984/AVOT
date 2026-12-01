import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { selfManagedSchema, setSelfManagedCatalog } from "@/server/services/consignor-access";

type Ctx = { params: Promise<{ id: string }> };

/** "ניהול עצמאי של תוכן קטלוגי": on / off. System ADMIN only (checked again in the service on the role itself). */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "consignorPortal.manage");
  const { id } = await params;
  return json(await setSelfManagedCatalog(user, id, await parseJson(req, selfManagedSchema)));
});
