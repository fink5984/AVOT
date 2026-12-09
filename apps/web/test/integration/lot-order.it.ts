import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { assignToCatalog } from "@/server/services/assignments";
import { createCatalog } from "@/server/services/catalogs";
import { moveLotInCatalog } from "@/server/services/lot-order";
import { hasDb, makeOrg, createPhotographedBook as createBook } from "./helpers";

describe.skipIf(!hasDb)("a lot dragged to another place in the catalog (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  let catalogId: string;
  let ids: string[] = [];
  const numbers = async () => (await db.lot.findMany({ where: { catalogId }, orderBy: { lotNumber: "asc" }, select: { id: true, lotNumber: true } }));

  beforeAll(async () => {
    ctx = await makeOrg("lotorder");
    catalogId = (await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: "O1", name: "סדר" })).id;
    for (let i = 0; i < 6; i++) {
      const { item } = await createBook(ctx.editor, { title: `ספר ${i + 1}` });
      ids.push((await assignToCatalog(ctx.editor, item.id, { catalogId })).id);
    }
  });

  it("the first lot goes to the end: the others step down and the numbers stay 1..6", async () => {
    const r = await moveLotInCatalog(ctx.editor, catalogId, ids[0]!, 6, 1);
    expect(r).toMatchObject({ from: 1, to: 6, shifted: 5 });
    const now = await numbers();
    expect(now.map((l) => l.lotNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(now.map((l) => l.id)).toEqual([ids[1], ids[2], ids[3], ids[4], ids[5], ids[0]]);
  });

  it("a lot goes up", async () => {
    await moveLotInCatalog(ctx.editor, catalogId, ids[5]!, 2, 5);
    expect((await numbers()).find((l) => l.id === ids[5])!.lotNumber).toBe(2);
    expect((await numbers()).map((l) => l.lotNumber)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("a screen that is out of date is refused and changes nothing", async () => {
    const before = await numbers();
    await expect(moveLotInCatalog(ctx.editor, catalogId, ids[0]!, 1, 1)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await numbers()).toEqual(before);
  });

  it("a number beyond the end is the end; the same place changes nothing; two quick moves at once end consistent", async () => {
    const at = async (id: string) => (await numbers()).find((l) => l.id === id)!.lotNumber;
    const a = await at(ids[2]!);
    expect((await moveLotInCatalog(ctx.editor, catalogId, ids[2]!, a, a)).shifted).toBe(0);
    await moveLotInCatalog(ctx.editor, catalogId, ids[2]!, 999, a);
    expect(await at(ids[2]!)).toBe(6);
    const x = await at(ids[3]!);
    const y = await at(ids[4]!);
    await Promise.allSettled([moveLotInCatalog(ctx.editor, catalogId, ids[3]!, 1, x), moveLotInCatalog(ctx.editor, catalogId, ids[4]!, 1, y)]);
    expect((await numbers()).map((l) => l.lotNumber)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
