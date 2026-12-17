import "server-only";
import { z } from "zod";
import { db } from "../db";
import { audit } from "../audit";
import { notFound } from "../errors";
import { assertHouse } from "../auth/houses";
import type { UserPrincipal } from "../auth/principal";
import { assertConsignorCatalogEditable } from "./catalog-ownership";
import { reviewAfterHumanEdit } from "./item-review";
import { assertBookNotPublished, assertLotNotPublished } from "./publish-lock";

/*
 * The English headline and description. They are approved together with the Hebrew: the book's (or combined lot's) one
 * approval covers both, and saving a change in the English ends it like a change in the Hebrew. Nothing of them is sent
 * to Bidspirit. Who may not change the Hebrew text (a published catalog, a consignor who manages the text) may not
 * change the English either.
 */

export const englishTextSchema = z.object({ title: z.string().max(500), description: z.string().max(20000) });
type Input = z.infer<typeof englishTextSchema>;
const values = (input: Input) => ({ headlineEn: input.title.trim() || null, descriptionEn: input.description.trim() || null });

export async function setItemEnglish(user: UserPrincipal, itemId: string, input: Input) {
  const found = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, select: { id: true, consignorId: true } });
  if (!found) throw notFound("הספר");
  await assertBookNotPublished(user, found.id);
  await assertConsignorCatalogEditable(user, found.consignorId);
  const data = values(input);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${found.id}::uuid FOR UPDATE`;
    const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: found.id } });
    const changed = (["headlineEn", "descriptionEn"] as const).filter((f) => data[f] !== item[f]);
    let { detailsVersion, reviewStatus } = item;
    if (changed.length) {
      // a new version of the details: what a reviewer saw before this change cannot be approved unseen
      ({ detailsVersion } = await tx.inventoryItem.update({ where: { id: item.id }, data: { ...data, detailsVersion: { increment: 1 } } }));
      if (await reviewAfterHumanEdit(tx, user, item, changed)) reviewStatus = "IN_REVIEW";
      await audit(user, { action: "inventory.english_updated", entityType: "inventory", entityId: item.id, inventoryItemId: item.id, data }, tx);
    }
    return { title: data.headlineEn ?? "", description: data.descriptionEn ?? "", detailsVersion, reviewStatus };
  });
}

export async function setLotEnglish(user: UserPrincipal, lotId: string, input: Input) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, select: { id: true, catalog: { select: { auctionHouseId: true } }, members: { where: { removedAt: null }, select: { item: { select: { consignorId: true } } } } } });
  if (!lot) throw notFound("הפריט");
  assertHouse(user, lot.catalog.auctionHouseId);
  await assertLotNotPublished(user, lot.id);
  for (const m of lot.members) await assertConsignorCatalogEditable(user, m.item.consignorId);
  const data = values(input);
  await db.lot.update({ where: { id: lot.id }, data });
  await audit(user, { action: "lot.english_updated", entityType: "lot", entityId: lot.id, data });
  return { title: data.headlineEn ?? "", description: data.descriptionEn ?? "" };
}
