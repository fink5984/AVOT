import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { assertAdmin, filterSchema, productivityReport } from "@/server/services/productivity";

const clean = (sp: URLSearchParams) => Object.fromEntries([...sp.entries()].filter(([, v]) => v !== ""));

/** "תפוקת עובדים": system admin only. The whole screen's data for the chosen period and filters. */
export const GET = route(async (req) => {
  const user = await authenticateUser(req);
  assertAdmin(user);
  const f = filterSchema.parse(clean(new URL(req.url).searchParams));
  return json(await productivityReport(user, f));
});
