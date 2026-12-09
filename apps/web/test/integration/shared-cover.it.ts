import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { createCatalog } from "@/server/services/catalogs";
import { coverOwner, designOfLot, findDesign, lotDesignFromBook, publishableCover, runDesignRenderJob } from "@/server/services/designs";
import { mergeLots } from "@/server/services/lot-members";
import { updateLot } from "@/server/services/lots";
import { hasDb, makeOrg, createLotReady } from "./helpers";

describe.skipIf(!hasDb)("a lot that is the book itself has no cover of its own (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  let catalogId: string;
  let tavinCatalogId: string;
  const plan = { family: "classic", profile: "bidspirit" };

  beforeAll(async () => {
    ctx = await makeOrg("sharedcover");
    catalogId = (await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: "SC1", name: "אבות" })).id;
    tavinCatalogId = (await createCatalog(ctx.editor, { auctionHouseId: ctx.house2.id, number: "SC1", name: "טבין" })).id;
  });

  const bookDesign = (organizationId: string, itemId: string) => db.itemDesign.create({ data: { organizationId, inventoryItemId: itemId, plan, planSource: "AUTO", status: "READY" } });

  it("an ordinary lot of the Avot house uses the book's design: viewing, finding and publishing all go to it", async () => {
    const lot = await createLotReady(ctx.editor, catalogId, { title: "ספר רגיל" });
    const design = await bookDesign(ctx.org.id, lot.inventoryItemId);
    expect(await coverOwner(ctx.org.id, lot.inventoryItemId, lot.id)).toMatchObject({ lotId: null, shared: true });
    expect((await findDesign(ctx.org.id, lot.inventoryItemId, lot.id))?.id).toBe(design.id);
    expect((await designOfLot(lot.id))?.id).toBe(design.id);
    // no design of its own is ever made for it
    expect((await lotDesignFromBook(ctx.org.id, lot.inventoryItemId, lot.id))?.id).toBe(design.id);
    expect(await db.itemDesign.count({ where: { lotId: lot.id } })).toBe(0);
    // a render job of a design that is not needed does nothing
    const own = await db.itemDesign.create({ data: { organizationId: ctx.org.id, inventoryItemId: lot.inventoryItemId, lotId: lot.id, plan, planSource: "AUTO", status: "READY", finalKey: "x" } });
    await runDesignRenderJob({ payload: { designId: own.id, mode: "final" }, createdById: null } as never);
    expect((await db.itemDesign.findUniqueOrThrow({ where: { id: own.id } })).finalKey).toBe("x");
    await db.itemDesign.delete({ where: { id: own.id } });
    expect(await publishableCover(lot.id)).toBeNull();
  });

  it("a lot whose text was written in the catalog is still the book (the text went to the book too); a lot of another house and a combined lot keep their own", async () => {
    const edited = await createLotReady(ctx.editor, catalogId, { title: "ספר שערכו בקטלוג" });
    await updateLot(ctx.editor, edited.id, { shortDescription: "כותרת שנכתבה בקטלוג" });
    expect((await coverOwner(ctx.org.id, edited.inventoryItemId, edited.id)).shared).toBe(true);

    const tavin = await createLotReady(ctx.editor, tavinCatalogId, { title: "ספר בטבין" });
    expect((await coverOwner(ctx.org.id, tavin.inventoryItemId, tavin.id)).shared).toBe(false);

    const a = await createLotReady(ctx.editor, catalogId, { title: "ספר א" });
    const b = await createLotReady(ctx.editor, catalogId, { title: "ספר ב" });
    await mergeLots(ctx.editor, { catalogId, lotIds: [a.id, b.id], keepLotId: a.id, startingPrice: "100" });
    expect((await coverOwner(ctx.org.id, a.inventoryItemId, a.id)).shared).toBe(false);
  });
});
