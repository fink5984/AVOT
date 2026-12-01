import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { assertAdmin, filterSchema, productivityDetails } from "@/server/services/productivity";
import type { MetricId } from "@/lib/productivity-metrics";

/** The books and operations behind one figure (a click on a metric). System admin only. */
export const GET = route(async (req) => {
  const user = await authenticateUser(req);
  assertAdmin(user);
  const sp = new URL(req.url).searchParams;
  const f = filterSchema.parse(Object.fromEntries([...sp.entries()].filter(([, v]) => v !== "")));
  const { metric, who } = z.object({ metric: z.string().max(30), who: z.string().uuid().optional() }).parse({ metric: sp.get("metric"), who: sp.get("who") || undefined });
  return json(await productivityDetails(user, f, metric as MetricId, who ?? null));
});
