/**
 * OPT-IN, LOCAL DATABASE ONLY: a throw-away catalog for rehearsing the synchronization by hand - two ready lots, one
 * combined lot, and one lot that still waits for approval. It refuses to run against any database that is not on this
 * computer.
 */
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { db } from "../src/server/db";
import { storage } from "../src/server/storage";
import type { UserPrincipal } from "../src/server/auth/principal";
import { createCatalog } from "../src/server/services/catalogs";
import { createConsignor } from "../src/server/services/consignors";
import { createItem } from "../src/server/services/inventory";
import { assignToCatalog } from "../src/server/services/assignments";
import { approveReview } from "../src/server/services/item-review";
import { mergeLots } from "../src/server/services/lot-members";
import { setStartingPrice } from "../src/server/services/lot-pricing";
import { updateLot } from "../src/server/services/lots";
import { setLotApproval } from "../src/server/services/lot-approval";
import { processAssetDerivatives } from "../src/server/services/derivatives";

async function main() {
  const host = new URL(process.env.DATABASE_URL!).hostname;
  if (!["127.0.0.1", "localhost"].includes(host)) throw new Error("הסקריפט רץ רק מול מסד נתונים מקומי");
  const row = await db.user.findUniqueOrThrow({ where: { email: "admin@avot.local" } });
  const user = { kind: "user", userId: row.id, organizationId: row.organizationId, role: "ADMIN", name: row.name, email: row.email, houseIds: null, extraPermissions: [] } as unknown as UserPrincipal;
  const house = await db.auctionHouse.findFirstOrThrow({ where: { organizationId: row.organizationId, slug: "avot" } });
  const number = `BS${Date.now() % 100000}`;
  const catalog = await createCatalog(user, { auctionHouseId: house.id, number, name: `תרגול ביטספיריט ${number}` });
  const consignor = await createConsignor(user, { name: `מפקיד תרגול ${number}` });

  async function book(n: number, title: string, photos: number, approved: boolean) {
    const { item } = await createItem(user, { title, consignorId: consignor.id, catalogHeadline: `${title} - מהדורה נדירה`, catalogDescription: `תיאור לדוגמה של ${title}.\nנדפס בוורשה. כריכה חדשה.`, conditionNotes: "מצב טוב, כתמים קלים", opId: randomUUID() });
    for (let i = 1; i <= photos; i++) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200"><rect width="100%" height="100%" fill="#e9dcc3"/><text x="450" y="620" font-size="220" text-anchor="middle" fill="#5b3a1e">${n}.${i}</text></svg>`;
      const bytes = await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
      const assetId = randomUUID();
      const key = `orgs/${row.organizationId}/originals/${assetId}/primary.jpg`;
      await storage().putBuffer(key, bytes, "image/jpeg");
      await db.photoAsset.create({
        data: {
          id: assetId,
          organizationId: row.organizationId,
          inventoryItemId: item.id,
          category: i === 1 ? "COVER" : "INTERIOR",
          captureId: randomUUID(),
          source: "IMPORT",
          sequence: i,
          sortOrder: i,
          capturedAt: new Date(),
          files: { create: [{ role: "PRIMARY", originalFilename: `${n}-${i}.jpg`, mimeType: "image/jpeg", extension: "jpg", sizeBytes: BigInt(bytes.length), sha256: createHash("sha256").update(bytes).digest("hex"), storageKey: key, uploadStatus: "VERIFIED", verifiedAt: new Date() }] },
        },
      });
      await processAssetDerivatives(assetId);
    }
    // the first analysis is recorded without calling a model
    await db.inventoryItem.update({ where: { id: item.id }, data: { photoCount: photos, photoStatus: "COMPLETED", photoCompletedAt: new Date(), aiStatus: "COMPLETED", aiCompletedAt: new Date() } });
    if (approved) await approveReview(user, item.id, { detailsVersion: (await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).detailsVersion });
    const lot = await assignToCatalog(user, item.id, { catalogId: catalog.id });
    await setStartingPrice(user, lot.id, { price: String(50 * n) });
    return lot.id;
  }

  await book(1, "ספר תרגול ראשון", 3, true);
  await book(2, "ספר תרגול שני", 2, true);
  const parts = [await book(3, "כרך א", 4, true), await book(4, "כרך ב", 3, true), await book(5, "כרך ג", 5, true)];
  await mergeLots(user, { catalogId: catalog.id, lotIds: parts, keepLotId: parts[0]!, startingPrice: "300" });
  await updateLot(user, parts[0]!, { title: "שלושה כרכים", description: "סט של שלושה כרכים.\nנמכרים יחד." });
  await setLotApproval(user, parts[0]!, { approve: true });
  await book(6, "ספר שעוד לא אושר", 2, false);

  console.log(`נוצר קטלוג תרגול: ${catalog.name}`);
  console.log(`${process.env.APP_URL ?? "http://localhost:3200"}/catalogs/${catalog.id}/bidspirit`);
  await db.$disconnect();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await db.$disconnect();
  process.exit(1);
});
