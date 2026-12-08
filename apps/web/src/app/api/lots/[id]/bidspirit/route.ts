import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { postponeLot } from "@/server/bidspirit/sync";
import { lotSyncDetail } from "@/server/bidspirit/views";
import { nudgeAutoSync } from "@/server/bidspirit/auto";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.view");
  const detail = await lotSyncDetail(user, (await params).id);
  if (detail.linked && detail.queued) nudgeAutoSync(detail.catalogId);
  return json(detail);
});

/** "מאוחר יותר": stop reminding about this exact change. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "bidspirit.view");
  const { postpone } = await parseJson(req, z.object({ postpone: z.string().length(64) }));
  await postponeLot(user, (await params).id, postpone);
  return json({ ok: true });
});
