/**
 * One-time (the house's request): the lots of books that moved on before any sale, recorded "not sold", become
 * "removed from the sale", and their catalogs close the numbers up (the system's own healLotNumbers). Without "apply"
 * it only counts. With it, every lot of those catalogs is written to backups/ first.
 *
 *   npx dotenv -e .env.local -- tsx --conditions=react-server scripts/unsold-moved-close-numbers.ts [apply]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { db } from "../src/server/db";
import { healLotNumbers } from "../src/server/services/lot-members";

async function main() {
  const apply = process.argv[2] === "apply";
  const lots = await db.$queryRaw<{ id: string; catalogId: string }[]>`
    SELECT l.id, l."catalogId" FROM "Lot" l JOIN "Catalog" c ON c.id = l."catalogId"
    WHERE l."commercialStatus" = 'UNSOLD' AND l."assignmentStatus" = 'ENDED' AND l."mergedIntoLotId" IS NULL
      AND l."endReason" LIKE 'הועבר%' AND c."saleFinishedAt" IS NULL AND c.status <> 'ARCHIVED'
      AND NOT EXISTS (SELECT 1 FROM "Purchase" p WHERE p."lotId" = l.id)`;
  const catalogs = await db.catalog.findMany({ where: { id: { in: [...new Set(lots.map((l) => l.catalogId))] } }, select: { id: true, number: true } });
  const select = { id: true, catalogId: true, lotNumber: true, commercialStatus: true, assignmentStatus: true, mergedIntoLotId: true } as const;
  const before = await db.lot.findMany({ where: { catalogId: { in: catalogs.map((c) => c.id) } }, select });
  console.log(`lots to change: ${lots.length}, catalogs: ${catalogs.map((c) => c.number).join(", ")}`);
  if (apply) {
    mkdirSync("../../backups", { recursive: true });
    const file = `../../backups/unsold-numbers-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    writeFileSync(file, JSON.stringify(before));
    console.log("backup", file);
    const r = await db.lot.updateMany({ where: { id: { in: lots.map((l) => l.id) }, commercialStatus: "UNSOLD" }, data: { commercialStatus: "WITHDRAWN" } });
    console.log(`changed to removed: ${r.count}`);
    for (const c of catalogs) await healLotNumbers(c.id);
  }
  const after = new Map((await db.lot.findMany({ where: { catalogId: { in: catalogs.map((c) => c.id) } }, select })).map((l) => [l.id, l]));
  for (const c of catalogs) {
    const mine = before.filter((l) => l.catalogId === c.id);
    const shown = [...after.values()].filter((l) => l.catalogId === c.id && !l.mergedIntoLotId).map((l) => l.lotNumber).sort((a, b) => a - b);
    const renumbered = mine.filter((l) => !after.get(l.id)!.mergedIntoLotId && after.get(l.id)!.lotNumber !== l.lotNumber).length;
    console.log(`catalog ${c.number}: ${shown.length} lots, numbers ${shown[0] ?? "-"}..${shown.at(-1) ?? "-"} ${shown.every((n, i) => n === i + 1) ? "(no gaps)" : "(gaps)"}, renumbered ${renumbered}`);
  }
  await db.$disconnect();
}
main().catch(async (e) => {
  console.log(e instanceof Error ? e.message : e);
  await db.$disconnect();
  process.exit(1);
});
