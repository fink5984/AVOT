import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { assignToCatalog } from "@/server/services/assignments";
import { createCatalog } from "@/server/services/catalogs";
import { createConsignor } from "@/server/services/consignors";
import { applyBulkConsignor, previewBulkConsignor } from "@/server/services/bulk-consignor";
import { mergeLots } from "@/server/services/lot-members";
import { hasDb, makeOrg, createPhotographedBook as createBook, consignorOf } from "./helpers";

describe.skipIf(!hasDb)("giving many books to one consignor (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  let target: string;
  let other: string;
  const books: { id: string; n: string }[] = [];
  const owner = async (id: string) => (await db.inventoryItem.findUniqueOrThrow({ where: { id }, select: { consignorId: true } })).consignorId;

  beforeAll(async () => {
    ctx = await makeOrg("bulkcons");
    target = (await createConsignor(ctx.editor, { name: "יעד כהן" })).id;
    other = (await createConsignor(ctx.editor, { name: "לוי אחר" })).id;
    const first = await consignorOf(ctx.editor);
    for (let i = 0; i < 5; i++) {
      const { item } = await createBook(ctx.editor, { title: `ספר ${i + 1}`, consignorId: i === 0 ? target : i < 3 ? other : first });
      books.push({ id: item.id, n: item.inventoryNumber });
    }
  });

  it("says before anything changes who the books belong to now", async () => {
    const p = await previewBulkConsignor(ctx.editor, books.map((b) => b.id), target);
    expect(p).toMatchObject({ total: 5, same: 1, blocked: [], unassigned: [] });
    expect(p.fromOthers.map((g) => [g.name, g.books.length])).toEqual(expect.arrayContaining([["לוי אחר", 2], ["מפקיד בדיקות", 2]]));
    // nothing moved by looking
    expect(await owner(books[1]!.id)).toBe(other);
  });

  it("applies it, and every book now belongs to the consignor", async () => {
    const r = await applyBulkConsignor(ctx.editor, books.map((b) => b.id), target);
    expect(r).toMatchObject({ changed: 4, same: 1, failed: [] });
    for (const b of books) expect(await owner(b.id)).toBe(target);
    // the history says from whom to whom
    const log = await db.auditLog.findMany({ where: { action: "inventory.consignor_changed", inventoryItemId: books[1]!.id } });
    expect(log).toHaveLength(1);
    // a second time there is nothing to do
    expect(await applyBulkConsignor(ctx.editor, books.map((b) => b.id), target)).toMatchObject({ changed: 0, same: 5 });
  });

  it("a combined lot moves only with all its books; one book of it alone is refused and the rest still move", async () => {
    const catalog = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: "BC1", name: "מפקיד" });
    const lots = [];
    for (const b of books.slice(0, 3)) lots.push(await assignToCatalog(ctx.editor, b.id, { catalogId: catalog.id }));
    await mergeLots(ctx.editor, { catalogId: catalog.id, lotIds: [lots[0]!.id, lots[1]!.id], keepLotId: lots[0]!.id });
    const third = books[2]!.id;
    const [a, b] = [books[0]!.id, books[1]!.id];
    // preview: one book of the combined lot is blocked, with the reason
    const p = await previewBulkConsignor(ctx.editor, [a, third], other);
    expect(p.blocked.map((x) => x.id)).toEqual([a]);
    expect(p.blocked[0]!.reason).toContain("לוט משולב");
    const r = await applyBulkConsignor(ctx.editor, [a, third], other);
    expect(r.changed).toBe(1);
    expect(r.failed.map((f) => f.id)).toEqual([a]);
    expect(await owner(a)).toBe(target);
    expect(await owner(third)).toBe(other);
    // the whole combined lot together does move
    expect(await applyBulkConsignor(ctx.editor, [a, b], other)).toMatchObject({ changed: 2, failed: [] });
    expect(await owner(a)).toBe(other);
    expect(await owner(b)).toBe(other);
  });

  it("a book of another organization is never touched", async () => {
    const foreign = await makeOrg("bulkcons-other");
    const { item } = await createBook(foreign.editor, { title: "של אחרים" });
    await expect(previewBulkConsignor(ctx.editor, [item.id], target)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
