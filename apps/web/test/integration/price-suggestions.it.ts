import { afterEach, describe, expect, it } from "vitest";
import type { Job } from "@prisma/client";
import { db } from "@/server/db";
import { setProviderOverride } from "@/server/ai/providers";
import { createCatalog } from "@/server/services/catalogs";
import { moveLotToCatalog } from "@/server/services/lots";
import { pricingTextOfLot } from "@/server/pricing/lot-text";
import { priceSuggestionOfLot, runPriceSuggestionJob } from "@/server/services/price-suggestions";
import { createLotReady, hasDb, makeOrg } from "./helpers";

/* When the suggested price is made again - and when it is not paid for again. */

/** every model call of these tests is counted; a run that searched and priced would need more than this answers */
let asked = 0;
const answering = (significant: boolean) => {
  asked = 0;
  setProviderOverride({
    name: "gemini",
    model: "fake",
    generate: async () => {
      asked++;
      return { text: JSON.stringify({ significant }), usage: null, model: "fake" };
    },
  } as never);
};
afterEach(() => setProviderOverride(null));

async function setup(tag: string) {
  const org = await makeOrg(tag);
  const make = (number: string) => createCatalog(org.admin, { auctionHouseId: org.house.id, number, name: `קטלוג ${number}` });
  const from = await make(`P${Date.now() % 1000000}`);
  const to = await make(`Q${Date.now() % 1000000}`);
  const lot = await createLotReady(org.admin, from.id, { title: "ספר בדיקה" });
  const approve = (headline: string) => db.inventoryItem.update({ where: { id: lot.inventoryItemId }, data: { reviewStatus: "APPROVED", catalogHeadline: headline, catalogDescription: "מהדורה ראשונה, כריכה מקורית" } });
  const run = (lotId: string) => runPriceSuggestionJob({ id: "00000000-0000-0000-0000-000000000000", organizationId: org.org.id, createdById: null, deferrals: 0, payload: { lotId, auto: true } } as unknown as Job);
  const rows = (lotId: string) => db.lotPriceSuggestion.findMany({ where: { lotId } });
  /** a finished suggestion made from the lot's text as it is now */
  const priced = async (lotId: string) => {
    const source = await pricingTextOfLot(db, lotId);
    await db.lotPriceSuggestion.create({ data: { organizationId: org.org.id, lotId, status: "DONE", textHash: source.textHash, openingUsd: 80, confidence: "high", costUsd: 0.04, result: { findings: [], source: { headline: source.text.headline, description: source.text.description, books: source.books } } } });
  };
  return { org, from, to, lot, approve, run, rows, priced };
}

describe.skipIf(!hasDb)("the suggested price of a lot", () => {
  it("is not made for a book that was not approved", async () => {
    const s = await setup("price-unapproved");
    answering(true);
    await s.run(s.lot.id);
    expect(await s.rows(s.lot.id)).toHaveLength(0);
    expect(asked).toBe(0);
  });

  it("goes with the book to another catalog, at no cost", async () => {
    const s = await setup("price-move");
    await s.approve("ספר בדיקה, ונציה שס\"א");
    await s.priced(s.lot.id);
    const moved = await moveLotToCatalog(s.org.admin, s.lot.id, s.to.id);
    // entering a catalog approved asks for the check
    expect(await db.job.count({ where: { type: "PRICE_SUGGEST", payload: { path: ["lotId"], equals: moved.id } } })).toBe(1);
    answering(true);
    await s.run(moved.id);
    const rows = await s.rows(moved.id);
    expect(rows.map((r) => [r.status, Number(r.openingUsd), Number(r.costUsd)])).toEqual([["DONE", 80, 0]]);
    expect(asked).toBe(0);
    expect((await priceSuggestionOfLot(s.org.admin, moved.id)).suggestion).toMatchObject({ openingUsd: "80.00", stale: false });
  });

  it("is kept when only punctuation changed, and after a small question when the change cannot move the price", async () => {
    const s = await setup("price-text");
    await s.approve("ספר בדיקה, ונציה");
    await s.priced(s.lot.id);
    answering(true);
    await s.approve("ספר בדיקה - ונציה.");
    await s.run(s.lot.id);
    expect(asked).toBe(0);

    answering(false);
    await s.approve("ספר בדיקה נאה ומהודר, ונציה");
    await s.run(s.lot.id);
    expect(asked).toBe(1);
    const rows = await s.rows(s.lot.id);
    expect(rows).toHaveLength(1);
    expect((await priceSuggestionOfLot(s.org.admin, s.lot.id)).suggestion?.stale).toBe(false);
  });
});
