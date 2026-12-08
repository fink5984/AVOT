/**
 * Before a release: how many uploaded lots would the code in this checkout send again? A lot that did not change in
 * AVOT should not be one of them. Reads only.
 *
 *   npx dotenv -e .env.local -- tsx --conditions=react-server scripts/bidspirit-resend-check.ts
 */
import { db } from "../src/server/db";
import { currentLots } from "../src/server/bidspirit/sync";

async function main() {
  const sales = await db.externalSale.findMany({ where: { unlinkedAt: null }, include: { connection: true } });
  for (const sale of sales) {
    const rows = await db.externalLot.findMany({ where: { saleId: sale.id, status: "SYNCED", hiddenAt: null }, select: { lotId: true, syncedHash: true } });
    const now = new Map((await currentLots(sale.connection, sale, sale.organizationId, sale.catalogId)).map((l) => [l.source.lotId, l]));
    const again = rows.filter((r) => now.has(r.lotId) && now.get(r.lotId)!.hash !== r.syncedHash).map((r) => now.get(r.lotId)!.source.lotNumber);
    console.log(`sale ${sale.externalId} (automatic: ${sale.autoSync}): ${rows.length} uploaded, ${again.length} would be sent again${again.length ? `: lots ${again.sort((a, b) => a - b).join(", ")}` : ""}`);
  }
  await db.$disconnect();
}

main().catch(async (err) => {
  console.log(err instanceof Error ? err.message : err);
  await db.$disconnect();
  process.exit(1);
});
