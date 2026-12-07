import { describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { assignToCatalog, setLotCommercialStatus } from "@/server/services/assignments";
import { createCatalog } from "@/server/services/catalogs";
import { getItemDetail } from "@/server/services/inventory";
import { listLots, moveLotToCatalog } from "@/server/services/lots";
import { getLotComposition, mergeLots } from "@/server/services/lot-members";
import { createLotReady, hasDb, makeOrg } from "./helpers";

/* A book that moved to another catalog is shown only where it is now; sale results stay where they happened. */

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
    const history = JSON.stringify([detail.events.map((e) => [e.reason, e.fromStatus, e.toStatus]), detail.audit.map((a) => [a.action, a.data])]);
    expect(history).not.toContain(s.from.number);
    expect(history).not.toContain("WITHDRAWN");
    expect(history).not.toContain("lot.moved_catalog");
    // the lot that moved in is not listed as one that was merged into it
    expect((await getLotComposition(moved.id)).absorbed).toEqual([]);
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

  it("an unsold or withdrawn book that did not move stays; a sale result stays after the book moves on", async () => {
    const s = await setup("stays");
    const unsold = await createLotReady(s.org.admin, s.from.id, { title: "לא נמכר" });
    const withdrawn = await createLotReady(s.org.admin, s.from.id, { title: "הוסר" });
    await setLotCommercialStatus(s.org.admin, unsold.id, { status: "UNSOLD" });
    await setLotCommercialStatus(s.org.admin, withdrawn.id, { status: "WITHDRAWN" });
    expect(await s.rows(s.from.id)).toEqual([[1, "לא נמכר"], [2, "הוסר"]]);
    await assignToCatalog(s.org.admin, unsold.inventoryItemId, { catalogId: s.to.id });
    expect(await s.rows(s.from.id)).toEqual([[1, "לא נמכר"], [2, "הוסר"]]);
    await assignToCatalog(s.org.admin, withdrawn.inventoryItemId, { catalogId: s.to.id });
    expect(await s.rows(s.from.id)).toEqual([[1, "לא נמכר"]]);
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
