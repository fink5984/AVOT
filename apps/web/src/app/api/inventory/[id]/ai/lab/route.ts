import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { assertLabPassword, getLabState, labSchema, rewriteCheap, runCheap, runLab } from "@/server/services/ai-lab";

type Ctx = { params: Promise<{ id: string }> };

/** The three-engine experiment. POST for both reading and running, so the password travels in the body only. Admin only. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "ai.settings");
  const { id } = await params;
  const input = await parseJson(req, labSchema);
  assertLabPassword(user.userId, input.password);
  if (input.action === "run") await runLab(user, id, input.addendum?.trim() || null);
  if (input.action === "cheap") await runCheap(user, id);
  if (input.action === "rewrite") await rewriteCheap(user, id, input.answers ?? []);
  return json(await getLabState(user, id));
});
