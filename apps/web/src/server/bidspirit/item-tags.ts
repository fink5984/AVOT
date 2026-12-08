import "server-only";
import { z } from "zod";
import { db } from "../db";
import { notFound } from "../errors";
import { audit } from "../audit";
import type { UserPrincipal } from "../auth/principal";
import { MAX_TAGS, TAG_CODES } from "./tags";

export const itemTagsSchema = z.object({ tags: z.array(z.string().refine((t) => TAG_CODES.includes(t), "תגית לא מוכרת")).max(MAX_TAGS) });

/** A person's choice. None = back to the AI's choosing. */
export async function setItemTags(user: UserPrincipal, itemId: string, input: z.infer<typeof itemTagsSchema>) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, select: { bidspiritTags: true } });
  if (!item) throw notFound("הספר");
  const tags = [...new Set(input.tags)];
  await db.inventoryItem.update({ where: { id: itemId }, data: { bidspiritTags: tags, bidspiritTagsManual: tags.length > 0 } });
  await audit(user, { action: "bidspirit.tags_changed", entityType: "inventory", entityId: itemId, inventoryItemId: itemId, data: { before: item.bidspiritTags, after: tags } });
  return { codes: tags, manual: tags.length > 0 };
}
