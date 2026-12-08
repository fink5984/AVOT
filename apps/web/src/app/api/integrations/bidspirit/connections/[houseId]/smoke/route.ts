import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { assertHouse } from "@/server/auth/houses";
import { audit } from "@/server/audit";
import { AppError } from "@/server/errors";
import { json, parseJson, route } from "@/server/http";
import { connectionOfHouse } from "@/server/bidspirit/connection";
import { reportMarkdown, runSmoke } from "@/server/bidspirit/smoke";

type Ctx = { params: Promise<{ houseId: string }> };

const schema = z.object({
  saleId: z.string().trim().regex(/^\d{1,12}$/).optional(),
  write: z.boolean().default(false),
  confirm: z.string().trim().max(20).optional(),
  assumeUnpublished: z.boolean().default(false),
  index: z.number().int().min(1).max(999_999).optional(),
  removeImage: z.boolean().default(false),
  createSale: z.boolean().default(false),
  seller: z.string().trim().regex(/^\d{1,12}$/, "מספר מוכר לא תקין").optional(),
  createSeller: z.boolean().default(false),
  tags: z.boolean().default(false),
});

/** The controlled live trial, run by the server that holds the credentials. Reads only unless `write`. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "settings.manage");
  const { houseId } = await params;
  assertHouse(user, houseId);
  const connection = await connectionOfHouse(houseId);
  if (!connection || connection.organizationId !== user.organizationId) throw new AppError("CONFLICT", "יש לשמור קודם את הגדרות החיבור");
  const input = await parseJson(req, schema);
  await audit(user, { action: "bidspirit.smoke_test", entityType: "settings", entityId: connection.id, data: { saleId: input.saleId ?? null, write: input.write } });
  const report = await runSmoke({ ...input, connection });
  return json({ report, markdown: reportMarkdown(report) });
});
