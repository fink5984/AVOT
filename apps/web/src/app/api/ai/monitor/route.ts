import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { getAiMonitor } from "@/server/services/ai-monitor";

export const GET = route(async (req) => {
  const user = await authenticateUser(req, "ai.monitor");
  const hours = Number(new URL(req.url).searchParams.get("hours")) || 24;
  return json(await getAiMonitor(user.organizationId, Math.min(24 * 30, Math.max(1, hours))));
});
