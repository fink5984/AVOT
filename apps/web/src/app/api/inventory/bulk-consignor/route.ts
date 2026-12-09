import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { applyBulkConsignor, previewBulkConsignor } from "@/server/services/bulk-consignor";

const schema = z.object({
  itemIds: z.array(z.string().uuid()).min(1).max(1000),
  consignorId: z.string().uuid(),
  /** true = only say who the books belong to now; nothing changes */
  preview: z.boolean().default(false),
});

export const POST = route(async (req) => {
  const user = await authenticateUser(req, "inventory.edit");
  const body = await parseJson(req, schema);
  return json(body.preview ? await previewBulkConsignor(user, body.itemIds, body.consignorId) : await applyBulkConsignor(user, body.itemIds, body.consignorId));
});
