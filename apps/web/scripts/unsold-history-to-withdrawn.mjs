/**
 * One-time (the house's request): books that moved on before any sale were recorded "not sold". Their HISTORY entry of
 * that action now says "removed from the sale". Lots, numbers, prices and the books' current state are not touched.
 * Without "apply" it only counts. With it, the earlier values are written to backups/ first, then one transaction.
 *
 *   npx dotenv -e .env.local -- node scripts/unsold-history-to-withdrawn.mjs [apply]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const apply = process.argv[2] === "apply";

await db.$transaction(
  async (tx) => {
    if (!apply) await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    const lots = await tx.$queryRawUnsafe(`
      SELECT l.id FROM "Lot" l JOIN "Catalog" c ON c.id = l."catalogId"
      WHERE l."commercialStatus" = 'UNSOLD' AND l."assignmentStatus" = 'ENDED' AND l."mergedIntoLotId" IS NULL
        AND l."endReason" LIKE 'הועבר%' AND c."saleFinishedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "Purchase" p WHERE p."lotId" = l.id)`);
    const ids = lots.map((l) => l.id);
    const to = await tx.inventoryStatusEvent.findMany({ where: { dimension: "COMMERCIAL", toStatus: "UNSOLD", refId: { in: ids } } });
    // the next change of the same book names what it changed from: the same word
    const from = [];
    for (const e of to) {
      const next = await tx.inventoryStatusEvent.findFirst({ where: { inventoryItemId: e.inventoryItemId, dimension: "COMMERCIAL", createdAt: { gt: e.createdAt } }, orderBy: { createdAt: "asc" } });
      if (next?.fromStatus === "UNSOLD") from.push(next);
    }
    const prices = (await tx.lotPriceEvent.findMany({ where: { lotId: { in: ids }, kind: "ENDED" } })).filter((p) => p.data?.outcome === "UNSOLD");
    console.log(`lots ${ids.length}; history entries: ${to.length} "not sold" actions, ${from.length} following entries, ${prices.length} price-history entries`);
    if (!apply) return;

    mkdirSync("../../backups", { recursive: true });
    const file = `../../backups/unsold-history-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    writeFileSync(file, JSON.stringify({ toStatusWasUnsold: to.map((e) => e.id), fromStatusWasUnsold: from.map((e) => e.id), priceOutcomeWasUnsold: prices.map((p) => p.id) }, null, 1));
    console.log("backup", file);
    const a = await tx.inventoryStatusEvent.updateMany({ where: { id: { in: to.map((e) => e.id) } }, data: { toStatus: "WITHDRAWN" } });
    const b = await tx.inventoryStatusEvent.updateMany({ where: { id: { in: from.map((e) => e.id) } }, data: { fromStatus: "WITHDRAWN" } });
    for (const p of prices) await tx.lotPriceEvent.update({ where: { id: p.id }, data: { data: { ...p.data, outcome: "WITHDRAWN" } } });
    console.log(`changed: ${a.count} + ${b.count} + ${prices.length}`);
  },
  { timeout: 120_000 },
);
await db.$disconnect();
