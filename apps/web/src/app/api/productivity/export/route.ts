import { authenticateUser } from "@/server/auth/principal";
import { contentDisposition, route } from "@/server/http";
import { assertAdmin, filterSchema } from "@/server/services/productivity";
import { buildProductivityWorkbook } from "@/server/services/productivity-xlsx";

export const runtime = "nodejs";

/** "ייצוא לאקסל": the same period and filters as the screen. System admin only. */
export const GET = route(async (req) => {
  const user = await authenticateUser(req);
  assertAdmin(user);
  const f = filterSchema.parse(Object.fromEntries([...new URL(req.url).searchParams.entries()].filter(([, v]) => v !== "")));
  const file = await buildProductivityWorkbook(user, f);
  return new Response(new Uint8Array(file.buffer), {
    headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": contentDisposition(file.filename), "cache-control": "no-store" },
  });
});
