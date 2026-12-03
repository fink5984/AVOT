import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { getSettingsScreen, savePipelineSettings } from "@/server/ai/settings";

/** The AI 2.0 settings (limits, concurrency, gallery, design policy). A new settings version, admin only. */
export const PUT = route(async (req) => {
  const user = await authenticateUser(req, "ai.settings");
  const saved = await savePipelineSettings(user, await req.json().catch(() => ({})));
  return json({ ...saved, screen: await getSettingsScreen(user.organizationId) });
});
