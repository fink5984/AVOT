import "server-only";
import type { ExternalSale, PlatformConnection } from "@prisma/client";
import { db } from "../db";
import { evaluate, type Issue } from "./readiness";
import { currentLots, sentFactsOf, type CurrentLot } from "./sync";

/*
 * The status line of a catalog (how many lots are up to date) used to work out every lot again at every look: the text,
 * the pictures, the cover, the categories, the price, for 200 lots, to find that nothing had changed. Now every lot has a STAMP:
 * a fingerprint, made by the database itself, of every row the lot comes from (the lot, its books, their pictures, cuts,
 * categories, cover, requests...). A lot whose stamp is the same as when it was last worked out is taken from what was saved;
 * only a lot whose stamp changed is worked out again. Nothing about it is read into the application: the database answers
 * one short line per lot.
 *
 * The stamp is of CONTENT (every column of every row), so a deletion or any edit is seen, whatever the row's dates say.
 * Whatever is the same for every lot of the catalog (the sale, the connection's settings, the categories, the sellers, how
 * the sale was last worked on) is part of every stamp. What is not in the database (a picture file that is missing, the
 * time) is covered by an age limit: nothing saved is trusted for longer than ten minutes.
 */

/** raise it when the way a lot is worked out changes: everything saved is then worked out again */
export const STAMP_VERSION = "2";
export const MAX_AGE_MS = 10 * 60_000;

/** the stamp of every lot of the catalog, made by the database */
export async function lotStamps(organizationId: string, catalogId: string): Promise<Map<string, string>> {
  // every table is read once, only for the rows of this catalog's lots and books, and summed per lot: not a query per lot
  const rows = await db.$queryRaw<{ lotId: string; stamp: string }[]>`
    WITH l AS MATERIALIZED (
      SELECT id, "inventoryItemId" FROM "Lot"
      WHERE "catalogId" = ${catalogId}::uuid AND "organizationId" = ${organizationId}::uuid AND "assignmentStatus" = 'ACTIVE' AND "mergedIntoLotId" IS NULL
    ), li AS MATERIALIZED (
      SELECT id AS lot_id, "inventoryItemId" AS item_id FROM l
      UNION
      SELECT m."lotId", m."inventoryItemId" FROM "LotMember" m JOIN l ON l.id = m."lotId" WHERE m."removedAt" IS NULL
    ), items AS MATERIALIZED (SELECT DISTINCT item_id FROM li),
    h_item AS MATERIALIZED (SELECT t.id AS item_id, hashtext(t::text)::bigint AS h FROM "InventoryItem" t WHERE t.id IN (SELECT item_id FROM items)),
    h_cat AS MATERIALIZED (SELECT t."inventoryItemId" AS item_id, sum(hashtext(t::text)::bigint) AS h FROM "ItemCategory" t WHERE t."inventoryItemId" IN (SELECT item_id FROM items) GROUP BY 1),
    h_asset AS MATERIALIZED (SELECT t."inventoryItemId" AS item_id, sum(hashtext(t::text)::bigint) AS h FROM "PhotoAsset" t WHERE t."inventoryItemId" IN (SELECT item_id FROM items) GROUP BY 1),
    h_file AS MATERIALIZED (SELECT a."inventoryItemId" AS item_id, sum(hashtext(f::text)::bigint) AS h FROM "PhotoFile" f JOIN "PhotoAsset" a ON a.id = f."assetId" WHERE a."inventoryItemId" IN (SELECT item_id FROM items) GROUP BY 1),
    h_crop AS MATERIALIZED (SELECT t."inventoryItemId" AS item_id, sum(hashtext(t::text)::bigint) AS h FROM "ItemCrop" t WHERE t."inventoryItemId" IN (SELECT item_id FROM items) GROUP BY 1),
    h_gal AS MATERIALIZED (SELECT t."inventoryItemId" AS item_id, sum(hashtext(t::text)::bigint) AS h FROM "ItemGalleryEntry" t WHERE t."inventoryItemId" IN (SELECT item_id FROM items) GROUP BY 1),
    h_req AS MATERIALIZED (SELECT t."inventoryItemId" AS item_id, sum(hashtext(t::text)::bigint) AS h FROM "ConsignorChangeRequest" t WHERE t."inventoryItemId" IN (SELECT item_id FROM items) GROUP BY 1),
    h_cap AS MATERIALIZED (SELECT t."inventoryItemId" AS item_id, sum(hashtext(t::text)::bigint) AS h FROM "CaptureSession" t WHERE t."inventoryItemId" IN (SELECT item_id FROM items) GROUP BY 1),
    item_h AS MATERIALIZED (
      SELECT i.item_id, hashtext(concat_ws('|', h_item.h, h_cat.h, h_asset.h, h_file.h, h_crop.h, h_gal.h, h_req.h, h_cap.h))::bigint AS h
      FROM items i LEFT JOIN h_item USING (item_id) LEFT JOIN h_cat USING (item_id) LEFT JOIN h_asset USING (item_id) LEFT JOIN h_file USING (item_id)
        LEFT JOIN h_crop USING (item_id) LEFT JOIN h_gal USING (item_id) LEFT JOIN h_req USING (item_id) LEFT JOIN h_cap USING (item_id)
    ),
    h_render AS MATERIALIZED (SELECT t."designId", sum(hashtext(t::text)::bigint) AS h FROM "ItemDesignRender" t WHERE t."designId" IN (SELECT d.id FROM "ItemDesign" d WHERE d."lotId" IN (SELECT id FROM l) OR (d."lotId" IS NULL AND d."inventoryItemId" IN (SELECT item_id FROM items))) GROUP BY 1),
    h_design AS MATERIALIZED (
      SELECT d."lotId", d."inventoryItemId", hashtext(concat_ws('|', hashtext(d::text), r.h))::bigint AS h
      FROM "ItemDesign" d LEFT JOIN h_render r ON r."designId" = d.id
      WHERE d."lotId" IN (SELECT id FROM l) OR (d."lotId" IS NULL AND d."inventoryItemId" IN (SELECT item_id FROM items))
    ),
    g AS MATERIALIZED (
      SELECT concat_ws('|',
        (SELECT coalesce(sum(hashtext(t::text)::bigint), 0) FROM "Catalog" t WHERE t.id = ${catalogId}::uuid),
        (SELECT coalesce(sum(hashtext(t::text)::bigint), 0) FROM "Category" t WHERE t."organizationId" = ${organizationId}::uuid),
        (SELECT coalesce(sum(hashtext(t::text)::bigint), 0) FROM "ConsignorSeller" t WHERE t."organizationId" = ${organizationId}::uuid),
        (SELECT coalesce(sum(hashtext(t.pipeline::text)::bigint), 0) FROM "AiSettings" t WHERE t."organizationId" = ${organizationId}::uuid),
        (SELECT coalesce(sum(hashtext(concat_ws('|', s.id, s.categories::text, s.environment, s."autoSync"::text, c.settings::text, c.mode, c."baseUrl"))::bigint), 0)
           FROM "ExternalSale" s JOIN "PlatformConnection" c ON c.id = s."connectionId" WHERE s."catalogId" = ${catalogId}::uuid AND s."unlinkedAt" IS NULL),
        (SELECT coalesce(sum(hashtext(concat_ws('|', e."lotId", e."externalId", e."externalIndex", e."hiddenAt"::text, e.status, e."syncedHash", e."postponedHash"))::bigint), 0)
           FROM "ExternalLot" e JOIN "ExternalSale" s ON s.id = e."saleId" WHERE s."catalogId" = ${catalogId}::uuid AND s."unlinkedAt" IS NULL)
      ) AS v
    ),
    per_lot AS MATERIALIZED (
      SELECT l.id AS lot_id,
        (SELECT coalesce(sum(ih.h), 0) FROM li JOIN item_h ih USING (item_id) WHERE li.lot_id = l.id) AS items,
        (SELECT coalesce(sum(d.h), 0) FROM h_design d WHERE d."lotId" = l.id OR (d."lotId" IS NULL AND d."inventoryItemId" IN (SELECT item_id FROM li WHERE lot_id = l.id))) AS designs,
        (SELECT coalesce(sum(hashtext(t::text)::bigint), 0) FROM "LotMember" t WHERE t."lotId" = l.id) AS members,
        (SELECT coalesce(sum(hashtext(t::text)::bigint), 0) FROM "LotDisplayAsset" t WHERE t."lotId" = l.id) AS display_assets,
        (SELECT coalesce(sum(hashtext(t::text)::bigint), 0) FROM "LotDisplayCrop" t WHERE t."lotId" = l.id) AS display_crops,
        (SELECT coalesce(sum(hashtext(t::text)::bigint), 0) FROM "LotAiRun" t WHERE t."lotId" = l.id) AS runs
      FROM l
    )
    SELECT lot.id AS "lotId", md5(concat_ws('|', ${STAMP_VERSION}, (SELECT v FROM g), hashtext(lot::text), p.items, p.designs, p.members, p.display_assets, p.display_crops, p.runs)) AS stamp
    FROM "Lot" lot JOIN per_lot p ON p.lot_id = lot.id`;
  return new Map(rows.map((r) => [r.lotId, r.stamp]));
}

/** what the status line needs of a lot, saved */
export interface LightLot {
  lotId: string;
  lotNumber: number;
  title: string;
  books: number;
  images: number;
  hash: string;
  issues: Issue[];
  /** the lot is hidden or shown again in the sale: that goes up even when the lot is held back for something else */
  hides: boolean;
}

/** the lot as the screens' code expects to see it, from what was saved (only what the status line reads is there) */
export function asCurrentLot(l: LightLot): CurrentLot {
  return {
    source: { lotId: l.lotId, lotNumber: l.lotNumber, members: Array.from({ length: l.books }, () => ({ title: l.title })) },
    payload: { title: l.title, images: Array.from({ length: l.images }) },
    hash: l.hash,
  } as unknown as CurrentLot;
}

/**
 * The lots of the catalog for the status line: from what was saved when the stamp is the same, worked out again for the
 * ones that changed. Returns every active lot and its readiness issues.
 */
export async function lightLots(connection: PlatformConnection | null, link: ExternalSale | null, organizationId: string, catalogId: string): Promise<{ lots: LightLot[]; worked: number }> {
  const [stamps, saved, numbers] = await Promise.all([
    lotStamps(organizationId, catalogId),
    db.lotSyncCache.findMany({ where: { catalogId } }),
    db.lot.findMany({ where: { catalogId, organizationId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true, lotNumber: true }, orderBy: { lotNumber: "asc" } }),
  ]);
  const savedOf = new Map(saved.map((r) => [r.lotId, r]));
  const fresh = (id: string) => {
    const r = savedOf.get(id);
    return r && r.stamp === stamps.get(id) && Date.now() - r.computedAt.getTime() < MAX_AGE_MS ? (r.light as unknown as LightLot) : null;
  };
  const known = new Map<string, LightLot>();
  const redo: string[] = [];
  for (const { id } of numbers) {
    const hit = fresh(id);
    if (hit) known.set(id, hit);
    else redo.push(id);
  }
  if (redo.length) {
    const worked = await currentLots(connection, link, organizationId, catalogId, redo);
    // the only thing a lot's readiness asks of the other lots is whether its number is used twice
    const everyNumber = numbers.map((n) => ({ source: { lotId: n.id, lotNumber: n.lotNumber } })) as unknown as CurrentLot[];
    const cover = link ? (await sentFactsOf(link.id)).cover : new Set<string>();
    const issues = await evaluate(worked, everyNumber, { publishedCover: cover });
    for (const l of worked) {
      const light: LightLot = {
        lotId: l.source.lotId,
        lotNumber: l.source.lotNumber,
        title: l.payload.title || l.source.members[0]?.title || "",
        books: l.source.members.length,
        images: l.payload.images.length,
        hash: l.hash,
        issues: issues.filter((i) => i.lotId === l.source.lotId),
        hides: l.payload.fields.isHidden !== undefined,
      };
      known.set(l.source.lotId, light);
      const stamp = stamps.get(l.source.lotId)!;
      await db.lotSyncCache.upsert({ where: { lotId: light.lotId }, create: { lotId: light.lotId, catalogId, stamp, light: light as never, computedAt: new Date() }, update: { stamp, light: light as never, computedAt: new Date() } });
    }
  }
  // lots that left the catalog leave the saved ones too
  const gone = saved.filter((r) => !stamps.has(r.lotId)).map((r) => r.lotId);
  if (gone.length) await db.lotSyncCache.deleteMany({ where: { lotId: { in: gone } } });
  return { lots: numbers.flatMap((n) => (known.has(n.id) ? [known.get(n.id)!] : [])), worked: redo.length };
}
