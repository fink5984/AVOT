/**
 * One-time repair: gives back the starting price to lots that lost it when their book moved to another catalog.
 * Without the argument "apply" it only lists (read only). With it: one transaction, only lots whose price is still
 * empty and never had a price of their own; what was changed is written to backups/ first.
 *
 *   npx dotenv -e .env.local -- node scripts/restore-moved-prices.mjs [apply]
 */
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const apply = process.argv[2] === "apply";
const SQL = `
  SELECT now.id, now."organizationId", now."catalogId", now."lotNumber", c.number AS catalog, h.slug AS house, i."inventoryNumber" AS book,
         prev.id AS "prevId", prev."startingPrice"::text AS price, pc.number AS "fromCatalog", prev."commercialStatus"::text AS "prevStatus"
  FROM "Lot" now
  JOIN LATERAL (
    SELECT p.* FROM "LotMember" m
    JOIN "LotMember" pm ON pm."inventoryItemId" = m."inventoryItemId" AND pm."lotId" <> now.id AND pm."addedAt" < m."addedAt"
    JOIN "Lot" p ON p.id = pm."lotId"
    WHERE m."lotId" = now.id AND m."removedAt" IS NULL AND pm."removedAt" IS NULL
    ORDER BY pm."addedAt" DESC LIMIT 1) prev ON true
  JOIN "Catalog" c ON c.id = now."catalogId"
  JOIN "Catalog" pc ON pc.id = prev."catalogId"
  JOIN "AuctionHouse" h ON h.id = c."auctionHouseId"
  JOIN "InventoryItem" i ON i.id = now."inventoryItemId"
  WHERE now."assignmentStatus" = 'ACTIVE' AND now."mergedIntoLotId" IS NULL AND now."startingPrice" IS NULL
    AND prev."startingPrice" IS NOT NULL AND prev."commercialStatus" IN ('WITHDRAWN', 'UNSOLD')
    AND (SELECT count(*) FROM "LotMember" x WHERE x."lotId" = now.id AND x."removedAt" IS NULL) =
        (SELECT count(*) FROM "LotMember" y WHERE y."lotId" = prev.id AND y."removedAt" IS NULL)
    AND NOT EXISTS (SELECT 1 FROM "LotPriceEvent" e WHERE e."lotId" = now.id)
  ORDER BY c.number, now."lotNumber"`;

await db.$transaction(
  async (tx) => {
    if (!apply) await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    const rows = await tx.$queryRawUnsafe(SQL);
    for (const r of rows) console.log(`${r.house} catalog ${r.catalog} item ${r.lotNumber} (book ${r.book}): $${r.price}  <- catalog ${r.fromCatalog} (${r.prevStatus})`);
    console.log("lots:", rows.length);
    if (!apply) return;
    writeFileSync(`../../backups/restore-prices-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`, JSON.stringify(rows, null, 2));
    for (const r of rows) {
      const done = await tx.lot.updateMany({ where: { id: r.id, startingPrice: null }, data: { startingPrice: r.price, priceVersion: { increment: 1 } } });
      if (done.count !== 1) throw new Error(`lot ${r.id} changed meanwhile - nothing was written`);
      await tx.lotPriceEvent.create({
        data: { id: randomUUID(), organizationId: r.organizationId, lotId: r.id, catalogId: r.catalogId, lotNumber: r.lotNumber, kind: "SET", next: r.price, note: `המחיר הוחזר: אבד בהעברה מקטלוג ${r.fromCatalog}`, data: { fromLotId: r.prevId, restored: true } },
      });
    }
    console.log("restored:", rows.length);
  },
  { timeout: 60_000 },
);
await db.$disconnect();
