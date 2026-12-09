import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { createCatalog } from "@/server/services/catalogs";
import { updateItem } from "@/server/services/inventory";
import { updateLot } from "@/server/services/lots";
import { mergeLots } from "@/server/services/lot-members";
import { hasDb, makeOrg, createLotReady } from "./helpers";

describe.skipIf(!hasDb)("a lot of one book and its book are one text (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  let catalogId: string;
  const book = (id: string) => db.inventoryItem.findUniqueOrThrow({ where: { id } });
  const lotOf = (id: string) => db.lot.findUniqueOrThrow({ where: { id } });
  beforeAll(async () => {
    ctx = await makeOrg("twoway");
    catalogId = (await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: "TW1", name: "דו כיווני" })).id;
  });

  it("a text written in the catalog is written to the book too (one edit of the book), and the book's edit comes back to the lot, whatever the lot held", async () => {
    const lot = await createLotReady(ctx.editor, catalogId, { title: "ספר לבדיקה" });
    const before = await book(lot.inventoryItemId);
    await updateLot(ctx.editor, lot.id, { shortDescription: "כותרת שנכתבה בקטלוג", description: "תיאור שנכתב בקטלוג" });
    const after = await book(lot.inventoryItemId);
    expect([after.catalogHeadline, after.catalogDescription]).toEqual(["כותרת שנכתבה בקטלוג", "תיאור שנכתב בקטלוג"]);
    expect(after.detailsVersion).toBeGreaterThan(before.detailsVersion);
    // the other way: the lot text was written on purpose before, and still the book's edit is in the lot
    await updateItem(ctx.editor, lot.inventoryItemId, { catalogHeadline: "כותרת מהמלאי", catalogDescription: "תיאור מהמלאי" });
    const l = await lotOf(lot.id);
    expect([l.shortDescription, l.description]).toEqual(["כותרת מהמלאי", "תיאור מהמלאי"]);
  });

  it("a lot text that is emptied does not empty the book's; a combined lot is not written to any book", async () => {
    const lot = await createLotReady(ctx.editor, catalogId, { title: "ספר עם טקסט", shortDescription: "כותרת", description: "תיאור" });
    await updateLot(ctx.editor, lot.id, { shortDescription: "כותרת חדשה" });
    await updateLot(ctx.editor, lot.id, { shortDescription: null });
    expect((await book(lot.inventoryItemId)).catalogHeadline).toBe("כותרת חדשה");
    const a = await createLotReady(ctx.editor, catalogId, { title: "ספר א" });
    const b = await createLotReady(ctx.editor, catalogId, { title: "ספר ב" });
    await mergeLots(ctx.editor, { catalogId, lotIds: [a.id, b.id], keepLotId: a.id, startingPrice: "100" });
    await updateLot(ctx.editor, a.id, { description: "תיאור משותף ללוט המשולב" });
    expect((await book(a.inventoryItemId)).catalogDescription).not.toBe("תיאור משותף ללוט המשולב");
  });
});
