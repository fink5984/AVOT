import { describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { assignToCatalog, setLotCommercialStatus } from "@/server/services/assignments";
import { createCatalog, listCatalogs } from "@/server/services/catalogs";
import { currentLotOf, movedOnLotIds } from "@/server/services/moved-lots";
import { globalSearch } from "@/server/services/search";
import { getItemDetail } from "@/server/services/inventory";
import { deleteLot, listLots, moveLotToCatalog } from "@/server/services/lots";
import { getLotComposition, mergeLots } from "@/server/services/lot-members";
import { setStartingPrice } from "@/server/services/lot-pricing";
import { createLotReady, hasDb, makeOrg } from "./helpers";

/* A book that moved to another catalog is shown only where it is now. */

async function setup(tag: string) {
  const org = await makeOrg(tag);
  const make = (number: string) => createCatalog(org.admin, { auctionHouseId: org.house.id, number, name: `קטלוג ${number}` });
  const from = await make(`F${Date.now() % 100000}`);
  const to = await make(`T${Date.now() % 100000}`);
  const rows = async (catalogId: string) => (await listLots(org.admin, catalogId)).map((l) => [l.lotNumber, l.title]);
  return { org, from, to, rows };
}

describe.skipIf(!hasDb)("a book that moved to another catalog", () => {
  it("leaves the old catalog, whose numbering closes up, and its page forgets where it was", async () => {
    const s = await setup("moved");
    const lots = [];
    for (const title of ["ראשון", "שני", "שלישי"]) lots.push(await createLotReady(s.org.admin, s.from.id, { title }));
    const moved = await moveLotToCatalog(s.org.admin, lots[1]!.id, s.to.id);

    expect(await s.rows(s.from.id)).toEqual([[1, "ראשון"], [2, "שלישי"]]);
    expect(await s.rows(s.to.id)).toEqual([[1, "שני"]]);
    // nothing is deleted: the old row is only no longer a row of that catalog
    expect((await db.lot.findUniqueOrThrow({ where: { id: lots[1]!.id } })).mergedIntoLotId).toBe(moved.id);

    const detail = (await getItemDetail(s.org.admin, moved.inventoryItemId))!;
    expect(detail.lots.map((l) => l.catalog.id)).toEqual([s.to.id]);
    // ...but its history tells where it was
    expect(detail.pastAssignments).toMatchObject([{ catalog: expect.any(String), outcome: "WITHDRAWN", endedAt: expect.any(Date) }]);
    const history = JSON.stringify([detail.events.map((e) => [e.reason, e.fromStatus, e.toStatus]), detail.audit.map((a) => [a.action, a.data])]);
    expect(history).not.toContain(s.from.number);
    expect(history).not.toContain("WITHDRAWN");
    expect(history).not.toContain("lot.moved_catalog");
    // the lot that moved in is not listed as one that was merged into it
    expect((await getLotComposition(moved.id)).absorbed).toEqual([]);
  });

  it("removed from the new catalog, a moved book is in no catalog: the old one does not come back", async () => {
    const s = await setup("moved-then-removed");
    const lot = await createLotReady(s.org.admin, s.from.id, { title: "עבר והוסר" });
    const now = await assignToCatalog(s.org.admin, lot.inventoryItemId, { catalogId: s.to.id, replaceActive: true, endOutcome: "WITHDRAWN" });
    await deleteLot(s.org.admin, now.id);

    const detail = (await getItemDetail(s.org.admin, lot.inventoryItemId))!;
    expect(detail.lots).toEqual([]);
    expect(detail.item.commercialStatus).toBe("UNASSIGNED");
    expect(await s.rows(s.from.id)).toEqual([]);
    expect(await s.rows(s.to.id)).toEqual([]);
    expect((await globalSearch(s.org.admin, "עבר והוסר")).lots).toEqual([]);
    // the history still tells where it was
    expect(detail.pastAssignments).toHaveLength(1);
  });

  it("removed from the new catalog, the old lot does not hold a number of the old catalog: it starts at 1 again", async () => {
    const s = await setup("moved-removed-numbers");
    const [a, b, c] = [await createLotReady(s.org.admin, s.from.id, { title: "א" }), await createLotReady(s.org.admin, s.from.id, { title: "ב" }), await createLotReady(s.org.admin, s.from.id, { title: "ג" })];
    const now = await assignToCatalog(s.org.admin, a.inventoryItemId, { catalogId: s.to.id, replaceActive: true, endOutcome: "WITHDRAWN" });
    await deleteLot(s.org.admin, now.id);
    const { healLotNumbers } = await import("@/server/services/lot-members");
    await healLotNumbers(s.from.id);
    await healLotNumbers(s.from.id); // idempotent
    expect(await s.rows(s.from.id)).toEqual([[1, "ב"], [2, "ג"]]);
    expect((await db.lot.findUniqueOrThrow({ where: { id: b.id } })).lotNumber).toBe(1);
    expect((await db.lot.findUniqueOrThrow({ where: { id: c.id } })).lotNumber).toBe(2);
    // the old lot is only history: never a number of the catalog
    expect((await db.lot.findUniqueOrThrow({ where: { id: a.id } })).lotNumber).toBeLessThan(1);
  });

  it("a book moved before this rule is cleared when its old catalog is opened", async () => {
    const s = await setup("moved-before");
    const lot = await createLotReady(s.org.admin, s.from.id, { title: "ישן" });
    await moveLotToCatalog(s.org.admin, lot.id, s.to.id);
    // as the data looked before: ended, withdrawn, not marked
    await db.lot.update({ where: { id: lot.id }, data: { mergedIntoLotId: null, lotNumber: 1 } });
    const { healLotNumbers } = await import("@/server/services/lot-members");
    await healLotNumbers(s.from.id);
    expect(await s.rows(s.from.id)).toEqual([]);
  });

  it("an unsold or withdrawn book stays until it moves; then only its new place shows it", async () => {
    const s = await setup("stays");
    const unsold = await createLotReady(s.org.admin, s.from.id, { title: "לא נמכר" });
    const withdrawn = await createLotReady(s.org.admin, s.from.id, { title: "הוסר" });
    await createLotReady(s.org.admin, s.from.id, { title: "נשאר" });
    await setLotCommercialStatus(s.org.admin, unsold.id, { status: "UNSOLD" });
    await setLotCommercialStatus(s.org.admin, withdrawn.id, { status: "WITHDRAWN" });
    expect(await s.rows(s.from.id)).toEqual([[1, "לא נמכר"], [2, "הוסר"], [3, "נשאר"]]);

    const now = await assignToCatalog(s.org.admin, unsold.inventoryItemId, { catalogId: s.to.id });
    // the unsold lot leaves the screen but keeps its number and its result: nothing of that sale is rewritten
    expect(await s.rows(s.from.id)).toEqual([[2, "הוסר"], [3, "נשאר"]]);
    expect(await db.lot.findUniqueOrThrow({ where: { id: unsold.id } })).toMatchObject({ lotNumber: 1, commercialStatus: "UNSOLD", mergedIntoLotId: null });
    expect((await listCatalogs(s.org.admin)).find((c) => c.id === s.from.id)!.lotCount).toBe(2);
    expect((await globalSearch(s.org.admin, "לא נמכר")).lots.map((l) => l.id)).toEqual([now.id]);
    expect(await movedOnLotIds({ catalogIds: [s.from.id] })).toEqual([unsold.id]);
    expect(await currentLotOf(unsold.id)).toBe(now.id);
    expect((await getItemDetail(s.org.admin, unsold.inventoryItemId))!.lots.map((l) => l.id)).toEqual([now.id]);

    await assignToCatalog(s.org.admin, withdrawn.inventoryItemId, { catalogId: s.to.id });
    expect((await s.rows(s.from.id)).map(([, title]) => title)).toEqual(["נשאר"]);
  });

  it("takes its price along: moved, or assigned again after not selling", async () => {
    const s = await setup("price-moves");
    const moving = await createLotReady(s.org.admin, s.from.id, { title: "עובר" });
    const unsold = await createLotReady(s.org.admin, s.from.id, { title: "חוזר" });
    await setStartingPrice(s.org.admin, moving.id, { price: "150" });
    await setStartingPrice(s.org.admin, unsold.id, { price: "90" });

    const moved = await moveLotToCatalog(s.org.admin, moving.id, s.to.id);
    await setLotCommercialStatus(s.org.admin, unsold.id, { status: "UNSOLD" });
    const again = await assignToCatalog(s.org.admin, unsold.inventoryItemId, { catalogId: s.to.id });
    const price = async (id: string) => (await db.lot.findUniqueOrThrow({ where: { id } })).startingPrice?.toFixed(0) ?? null;
    expect([await price(moved.id), await price(again.id)]).toEqual(["150", "90"]);
    expect(await db.lotPriceEvent.findFirst({ where: { lotId: moved.id } })).toMatchObject({ kind: "SET" });
  });

  it("a merge inside one catalog still shows as the book's history", async () => {
    const s = await setup("merge-history");
    const a = await createLotReady(s.org.admin, s.from.id, { title: "א" });
    const b = await createLotReady(s.org.admin, s.from.id, { title: "ב" });
    await mergeLots(s.org.admin, { catalogId: s.from.id, lotIds: [a.id, b.id], keepLotId: a.id });
    const detail = (await getItemDetail(s.org.admin, b.inventoryItemId))!;
    expect(detail.lots.map((l) => l.id).sort()).toEqual([a.id, b.id].sort());
    expect((await getLotComposition(a.id)).absorbed.map((l) => l.id)).toEqual([b.id]);
  });
});
