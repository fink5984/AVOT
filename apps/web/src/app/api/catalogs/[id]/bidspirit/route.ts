import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { catalogOverview } from "@/server/bidspirit/views";

type Ctx = { params: Promise<{ id: string }> };

/** ?files=1 also checks that every picture file can be read (the full readiness check). */
export const GET = route<Ctx>(async (req, { params }) => {
  const files = new URL(req.url).searchParams.get("files") === "1";
  const user = await authenticateUser(req, files ? "bidspirit.check" : "bidspirit.view");
  return json(await catalogOverview(user, (await params).id, { checkFiles: files }));
});
