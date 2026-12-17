import "server-only";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { englishSegments, hasFormatting, plainText, sameSegments, segmentsFor, segmentsSchema, trimSegments } from "@/lib/rich-text";
import { asJson } from "../json";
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
 * approval covers both, and saving a change in the English ends it like a change in the Hebrew. A lot that has English
 * is sent to Bidspirit with it, in the platform's second language. Who may not change the Hebrew text (a published catalog, a consignor who manages the text) may not
 * change the English either.
 */

export const englishTextSchema = z.object({ title: z.string().max(500), description: z.string().max(20000), format: segmentsSchema.nullish() });
type Input = z.infer<typeof englishTextSchema>;
type Stored = { headlineEn: string | null; descriptionEn: string | null; descriptionEnFormat: unknown };

/** What is saved. A text that was there and is cleared stays as "" (not null), so it is cleared on Bidspirit too. */
function values(input: Input, was: Stored) {
  const description = input.description.trim();
  const segs = trimSegments(segmentsFor(input.description, input.format));
  return {
    headlineEn: input.title.trim() || (was.headlineEn === null ? null : ""),
    descriptionEn: description || (was.descriptionEn === null ? null : ""),
    descriptionEnFormat: hasFormatting(segs) && plainText(segs) === description ? segs : null,
  };
}
const changedFields = (data: ReturnType<typeof values>, was: Stored) =>
  (["headlineEn", "descriptionEn"] as const).filter(
    (f) => data[f] !== was[f] || (f === "descriptionEn" && !sameSegments(segmentsFor(data.descriptionEn, data.descriptionEnFormat), segmentsFor(was.descriptionEn, englishSegments(was.descriptionEnFormat)))),
  );
const columns = (data: ReturnType<typeof values>) => ({ ...data, descriptionEnFormat: data.descriptionEnFormat ? asJson(data.descriptionEnFormat) : Prisma.DbNull });
const answer = (data: ReturnType<typeof values>) => ({ title: data.headlineEn ?? "", description: data.descriptionEn ?? "", format: data.descriptionEnFormat });

export async function setItemEnglish(user: UserPrincipal, itemId: string, input: Input) {
  const found = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, select: { id: true, consignorId: true } });
  if (!found) throw notFound("הספר");
  await assertBookNotPublished(user, found.id);
  await assertConsignorCatalogEditable(user, found.consignorId);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${found.id}::uuid FOR UPDATE`;
    const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: found.id } });
    const data = values(input, item);
    const changed = changedFields(data, item);
    let { detailsVersion, reviewStatus } = item;
    if (changed.length) {
      // a new version of the details: what a reviewer saw before this change cannot be approved unseen
      ({ detailsVersion } = await tx.inventoryItem.update({ where: { id: item.id }, data: { ...columns(data), detailsVersion: { increment: 1 } } }));
      if (await reviewAfterHumanEdit(tx, user, item, changed)) reviewStatus = "IN_REVIEW";
      await audit(user, { action: "inventory.english_updated", entityType: "inventory", entityId: item.id, inventoryItemId: item.id, data: asJson(data) }, tx);
    }
    return { ...answer(data), detailsVersion, reviewStatus };
  });
}

export async function setLotEnglish(user: UserPrincipal, lotId: string, input: Input) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, select: { id: true, headlineEn: true, descriptionEn: true, descriptionEnFormat: true, catalog: { select: { auctionHouseId: true } }, members: { where: { removedAt: null }, select: { item: { select: { consignorId: true } } } } } });
  if (!lot) throw notFound("הפריט");
  assertHouse(user, lot.catalog.auctionHouseId);
  await assertLotNotPublished(user, lot.id);
  for (const m of lot.members) await assertConsignorCatalogEditable(user, m.item.consignorId);
  const data = values(input, lot);
  if (!changedFields(data, lot).length) return answer(data);
  await db.lot.update({ where: { id: lot.id }, data: columns(data) });
  await audit(user, { action: "lot.english_updated", entityType: "lot", entityId: lot.id, data: asJson(data) });
  return answer(data);
}
