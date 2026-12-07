import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { cancelRun, resumeRun } from "@/server/bidspirit/sync";
import { runDetail } from "@/server/bidspirit/views";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.view");
  return json(await runDetail(user, (await params).id));
});

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.sync");
  const { id } = await params;
  const { action } = await parseJson(req, z.object({ action: z.enum(["resume", "cancel"]) }));
  await (action === "resume" ? resumeRun : cancelRun)(user, id);
  return json(await runDetail(user, id));
});
