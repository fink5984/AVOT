import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { createCatalog } from "@/server/services/catalogs";
import { assignToCatalog } from "@/server/services/assignments";
import { createConsignor } from "@/server/services/consignors";
import { createItem, listInventory, updateItem } from "@/server/services/inventory";
import { createCustomer } from "@/server/services/customers";
import { cancelPurchase, correctPurchase, recordSale } from "@/server/services/sales";
import { finishSale } from "@/server/services/sale-finish";
import { mergeLots } from "@/server/services/lot-members";
import { applyBulkCommission, financeHistory, listConsignorItems, previewAgreement, previewBulkCommission, setAgreement } from "@/server/finance/commissions";
import { catalogFinanceIssues, lockCatalogTerms, setLotTerms } from "@/server/finance/lots";
import { addAdjustment, approveSettlement, cancelSettlement, generateSettlements, getSettlement, listSettlements, recordSettlementPayment, voidSettlementPayment } from "@/server/finance/settlements";
import { addDocument, listDocuments, readDocument } from "@/server/finance/documents";
import { consignorFigures } from "@/server/finance/overview";
import { settlementPdf } from "@/server/finance/report";
import { completePhotography, hasDb, makeOrg } from "./helpers";

type Ctx = Awaited<ReturnType<typeof makeOrg>>;

describe.skipIf(!hasDb)("consignor finance (real database)", () => {
  let ctx: Ctx;
  let seq = 0;
  beforeAll(async () => {
    ctx = await makeOrg("finance");
  });

  const consignor = async (rate?: string | null) => {
    const c = await createConsignor(ctx.admin, { name: `מפקיד ${++seq}` });
    if (rate !== undefined && rate !== null) await setAgreement(ctx.admin, c.id, { rate, expectedVersion: 0 });
    return c.id;
  };
  const book = async (consignorId: string, title = `ספר ${++seq}`) => {
    const { item } = await createItem(ctx.editor, { title, consignorId });
    await completePhotography(ctx.org.id, item.id);
    return item;
  };
  const rateOf = async (itemId: string) => {
    const c = await db.itemCommission.findUnique({ where: { inventoryItemId: itemId } });
    return c?.rate ? { rate: Number(c.rate), source: c.source } : null;
  };
  const bulk = async (consignorId: string, input: Parameters<typeof previewBulkCommission>[2], user = ctx.admin) => {
    const preview = await previewBulkCommission(user, consignorId, input);
    const opId = randomUUID();
    return { preview, opId, result: await applyBulkCommission(user, consignorId, { ...input, opId, token: preview.token }) };
  };
  const catalog = () => createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `C${++seq}-${Date.now() % 100000}`, name: "כספים" });
  const sell = async (lotId: string, hammerPrice: string, buyerPremium?: string) => {
    const c = await createCustomer(ctx.editor, { name: `קונה ${++seq}`, email: `f${seq}-${Date.now()}@example.test` });
    return recordSale(ctx.editor, { lotId, customerId: c.id, hammerPrice, buyerPremium });
  };

  it("a new item takes the default by itself; without a default it is 'not set', which is not 0%", async () => {
    const withDefault = await consignor("25");
    const zero = await consignor("0");
    const perItem = await consignor(null);
    expect(await rateOf((await book(withDefault)).id)).toEqual({ rate: 25, source: "DEFAULT" });
    expect(await rateOf((await book(zero)).id)).toEqual({ rate: 0, source: "DEFAULT" });
    expect(await rateOf((await book(perItem)).id)).toBeNull();
    const figures = await consignorFigures(ctx.admin, [zero, perItem]);
    expect(figures.get(zero)).toMatchObject({ items: 1, missing: 0, defaultRate: "0" });
    expect(figures.get(perItem)).toMatchObject({ items: 1, missing: 1, defaultRate: null });
  });

  it("bulk: exceptions for some, across pages by filter, decimals, back to default, never a silent skip, never twice", async () => {
    const c = await consignor("25");
    const books = [];
    for (let i = 0; i < 40; i++) books.push(await book(c, i < 30 ? `חריג ${i}` : `רגיל ${i}`));
    // "all matching the filter" - 30 books, more than one page of the list
    const page = await listConsignorItems(ctx.admin, c, { q: "חריג" }, 1, 10);
    expect(page).toMatchObject({ total: 30 });
    const input = { selection: { all: true as const, filter: { q: "חריג" }, exclude: [] }, action: "SET" as const, rate: "10" };
    const { preview, opId, result } = await bulk(c, input);
    expect(preview).toMatchObject({ selected: 30, affected: 30, unchanged: 0, rate: "10", blocked: [] });
    expect(result.changed).toBe(30);
    expect(await rateOf(books[0]!.id)).toEqual({ rate: 10, source: "CUSTOM" });
    expect(await rateOf(books[35]!.id)).toEqual({ rate: 25, source: "DEFAULT" });
    // the same request again changes nothing and answers the same
    expect(await applyBulkCommission(ctx.admin, c, { ...input, opId, token: preview.token })).toEqual(result);
    expect((await db.commissionBatch.count({ where: { consignorId: c } }))).toBe(1);

    await bulk(c, { selection: { ids: [books[1]!.id] }, action: "SET", rate: "12.5" });
    expect(await rateOf(books[1]!.id)).toEqual({ rate: 12.5, source: "CUSTOM" });
    expect((await listConsignorItems(ctx.admin, c, { crate: "12.5" }, 1)).total).toBe(1);
    expect((await listConsignorItems(ctx.admin, c, { ckind: "custom" }, 1)).total).toBe(30);
    await bulk(c, { selection: { ids: [books[1]!.id] }, action: "DEFAULT" });
    expect(await rateOf(books[1]!.id)).toEqual({ rate: 25, source: "DEFAULT" });
    await bulk(c, { selection: { ids: [books[2]!.id] }, action: "REMOVE" });
    expect(await rateOf(books[2]!.id)).toBeNull();
    expect((await listConsignorItems(ctx.admin, c, { ckind: "missing" }, 1)).total).toBe(1);

    const history = await financeHistory(ctx.admin, { inventoryItemId: books[1]!.id });
    expect(history.events.map((e) => e.action)).toEqual(["commission.reset_default", "commission.set", "commission.set", "commission.default_applied"]);
  });

  it("a confirmation made on old data is refused: two managers cannot overwrite each other", async () => {
    const c = await consignor("25");
    const b = await book(c);
    const input = { selection: { ids: [b.id] }, action: "SET" as const, rate: "10" };
    const stale = await previewBulkCommission(ctx.admin, c, input);
    await bulk(c, { selection: { ids: [b.id] }, action: "SET", rate: "15" });
    await expect(applyBulkCommission(ctx.admin, c, { ...input, opId: randomUUID(), token: stale.token })).rejects.toMatchObject({ code: "CONFLICT", details: { code: "STALE_SELECTION" } });
    expect(await rateOf(b.id)).toEqual({ rate: 15, source: "CUSTOM" });
  });

  it("changing the default: new only by default; applying to existing keeps exceptions and sold items", async () => {
    const c = await consignor("25");
    const [plain, custom, sold] = [await book(c), await book(c), await book(c)];
    await bulk(c, { selection: { ids: [custom.id] }, action: "SET", rate: "5" });
    const cat = await catalog();
    await sell((await assignToCatalog(ctx.editor, sold.id, { catalogId: cat.id })).id, "100");

    await setAgreement(ctx.admin, c, { rate: "20", expectedVersion: 1 });
    expect(await rateOf(plain.id)).toEqual({ rate: 25, source: "DEFAULT" });
    expect(await rateOf((await book(c)).id)).toEqual({ rate: 20, source: "DEFAULT" });

    const p = await previewAgreement(ctx.admin, c, "18");
    expect(p).toMatchObject({ counts: { NEW_ONLY: 0, EXISTING: 2, MISSING: 0 }, locked: 1, custom: 1 });
    await expect(setAgreement(ctx.admin, c, { rate: "18", apply: "EXISTING", expectedVersion: 1 })).rejects.toMatchObject({ code: "CONFLICT" });
    await setAgreement(ctx.admin, c, { rate: "18", apply: "EXISTING", expectedVersion: 2 });
    expect(await rateOf(plain.id)).toEqual({ rate: 18, source: "DEFAULT" });
    expect(await rateOf(custom.id)).toEqual({ rate: 5, source: "CUSTOM" });
    expect(await rateOf(sold.id)).toEqual({ rate: 25, source: "DEFAULT" });

    // a sold book still says, and is found by, the sale it was sold in
    const found = await listConsignorItems(ctx.admin, c, { catalogs: cat.id }, 1);
    expect(found.items.map((i) => [i.id, i.soldIn?.catalogNumber])).toEqual([[sold.id, cat.number]]);
    // the sold book is reported, not silently skipped, and changing it takes a documented correction
    const blocked = await previewBulkCommission(ctx.admin, c, { selection: { ids: [sold.id] }, action: "SET", rate: "1" });
    expect(blocked).toMatchObject({ affected: 0, blocked: [{ id: sold.id, reason: "הספר נמכר" }] });
    await bulk(c, { selection: { ids: [sold.id] }, action: "SET", rate: "1", correction: { reason: "טעות בהקלדה" } });
    expect(await rateOf(sold.id)).toEqual({ rate: 1, source: "CUSTOM" });
  });

  it("a book moved to another consignor takes the new terms", async () => {
    const a = await consignor("25");
    const b = await consignor("7");
    const it_ = await book(a);
    await updateItem(ctx.editor, it_.id, { consignorId: b });
    expect(await rateOf(it_.id)).toEqual({ rate: 7, source: "DEFAULT" });
    await updateItem(ctx.editor, it_.id, { consignorId: await consignor(null) });
    expect(await rateOf(it_.id)).toBeNull();
  });

  it("readiness: a missing commission blocks the final lock, 0% does not; a locked catalog refuses ordinary changes", async () => {
    const c = await consignor(null);
    const b = await book(c);
    const cat = await catalog();
    await assignToCatalog(ctx.editor, b.id, { catalogId: cat.id });
    expect(await catalogFinanceIssues(ctx.org.id, cat.id)).toMatchObject([{ message: "חסרה עמלת מוכר" }]);
    await expect(lockCatalogTerms(ctx.admin, cat.id)).rejects.toMatchObject({ details: { code: "FINANCE_NOT_READY" } });
    await bulk(c, { selection: { ids: [b.id] }, action: "SET", rate: "0" });
    expect(await catalogFinanceIssues(ctx.org.id, cat.id)).toEqual([]);
    await lockCatalogTerms(ctx.admin, cat.id);
    const p = await previewBulkCommission(ctx.admin, c, { selection: { ids: [b.id] }, action: "SET", rate: "10" });
    expect(p.affected).toBe(0);
    expect(p.blocked[0]!.reason).toContain("נעולים");
  });

  it("the settlement of the example: $4,500 hammer, $760 to the house, $3,740 to the consignor - and it never changes afterwards", async () => {
    const c = await consignor("25");
    const cat = await catalog();
    const rows = [["1000", "25"], ["800", "20"], ["500", "10"], ["2000", "15"], ["200", "0"]] as const;
    const lots: { id: string; item: string }[] = [];
    for (const [, rate] of rows) {
      const b = await book(c);
      if (rate !== "25") await bulk(c, { selection: { ids: [b.id] }, action: "SET", rate });
      lots.push({ id: (await assignToCatalog(ctx.editor, b.id, { catalogId: cat.id })).id, item: b.id });
    }
    const unsold = await book(c, "לא נמכר");
    await assignToCatalog(ctx.editor, unsold.id, { catalogId: cat.id });
    const purchases = [];
    for (let i = 0; i < rows.length; i++) purchases.push(await sell(lots[i]!.id, rows[i]![0], i === 0 ? "250" : undefined));
    await finishSale(ctx.editor, cat.id, { markUnknownUnsold: true, reason: "לא נמכר באולם" });

    // finishing the sale wrote the draft; calculating again gives the same one, not a second
    const first = await listSettlements(ctx.admin, { consignorId: c });
    await generateSettlements(ctx.admin, { catalogId: cat.id });
    await generateSettlements(ctx.admin, { catalogId: cat.id });
    const after = await listSettlements(ctx.admin, { consignorId: c });
    expect(after.settlements).toHaveLength(1);
    expect(after.settlements[0]!.id).toBe(first.settlements[0]!.id);
    const s = await getSettlement(ctx.admin, after.settlements[0]!.id);
    expect(s).toMatchObject({ status: "DRAFT", hammerTotal: "4500.00", commissionTotal: "760.00", netTotal: "3740.00", currency: "USD", soldItems: 5, buyerPremiumTotal: "250.00", collectedNet: "0.00" });
    expect(s.lines.filter((l) => !l.sold)).toHaveLength(1);

    await expect(recordSettlementPayment(ctx.admin, s.id, { opId: randomUUID(), amount: "1", currency: "USD", paidAt: "2026-01-01" })).rejects.toMatchObject({ code: "CONFLICT" });
    await approveSettlement(ctx.admin, s.id, s.version);

    // later changes to the agreement, the title and the consignor do not touch the snapshot
    await setAgreement(ctx.admin, c, { rate: "40", expectedVersion: 1, apply: "EXISTING" });
    // a sold book cannot be renamed at all any more
    await expect(updateItem(ctx.editor, lots[0]!.item, { title: "שם חדש לגמרי" })).rejects.toThrow(/נעולים לגמרי/);
    await generateSettlements(ctx.admin, { catalogId: cat.id });
    const frozen = await getSettlement(ctx.admin, s.id);
    expect(frozen.netTotal).toBe("3740.00");
    expect(frozen.lines.find((l) => l.itemId === lots[0]!.item)!.title).not.toBe("שם חדש לגמרי");
    expect((await listSettlements(ctx.admin, { consignorId: c })).settlements).toHaveLength(1);

    // payments: partial, several, duplicate, over the balance, voiding
    const pay = (amount: string, extra: Record<string, unknown> = {}) => recordSettlementPayment(ctx.admin, s.id, { opId: randomUUID(), amount, currency: "USD", paidAt: "2026-12-01", ...extra });
    const opId = randomUUID();
    await recordSettlementPayment(ctx.admin, s.id, { opId, amount: "1000", currency: "USD", paidAt: "2026-12-01", reference: "A1" });
    await recordSettlementPayment(ctx.admin, s.id, { opId, amount: "1000", currency: "USD", paidAt: "2026-12-01", reference: "A1" });
    expect(await getSettlement(ctx.admin, s.id)).toMatchObject({ paid: "1000.00", balance: "2740.00", payment: "PARTIAL" });
    await expect(pay("1000", { reference: "A1" })).rejects.toMatchObject({ details: { code: "DUPLICATE_PAYMENT" } });
    await expect(pay("5000")).rejects.toMatchObject({ details: { code: "OVER_BALANCE" } });
    await expect(pay("1", { currency: "EUR" })).rejects.toMatchObject({ code: "VALIDATION" });
    const second = await pay("2740");
    expect(await getSettlement(ctx.admin, s.id)).toMatchObject({ balance: "0.00", payment: "PAID" });
    await expect(cancelSettlement(ctx.admin, s.id, "טעות")).rejects.toMatchObject({ code: "CONFLICT" });
    await voidSettlementPayment(ctx.admin, second.id, "הוחזרה המחאה");
    const voided = await getSettlement(ctx.admin, s.id);
    expect(voided).toMatchObject({ balance: "2740.00", payment: "PARTIAL" });
    expect(voided.payments).toHaveLength(2);

    // a correction after approval is an adjustment with a reason, and the cancelled sale is pointed out
    const adj = { amount: "-100", reason: "נזק לפריט", opId: randomUUID() };
    await addAdjustment(ctx.admin, s.id, adj);
    await addAdjustment(ctx.admin, s.id, adj);
    expect(await getSettlement(ctx.admin, s.id)).toMatchObject({ netTotal: "3740.00", adjustments: "-100.00", owed: "3640.00", balance: "2640.00" });
    await correctPurchase(ctx.editor, purchases[1]!.id, { hammerPrice: "900" });
    await cancelPurchase(ctx.admin, purchases[4]!.id, { reason: "הקונה ביטל" });
    expect((await getSettlement(ctx.admin, s.id)).warnings).toHaveLength(2);

    expect((await consignorFigures(ctx.admin, [c])).get(c)!.balances).toEqual([{ currency: "USD", amount: "2640.00" }]);

    // the report, in Hebrew, from the snapshot
    const report = await settlementPdf(ctx.admin, s.id);
    expect(report.pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(report.pdf.length).toBeGreaterThan(10_000);
  });

  it("combined lot: one rate is counted once; different rates need a method; a split adds up exactly", async () => {
    const c = await consignor("20");
    const cat = await catalog();
    const lotOf = async (rates: (string | null)[]) => {
      const lots = [];
      const items = [];
      for (const r of rates) {
        const b = await book(c);
        if (r) await bulk(c, { selection: { ids: [b.id] }, action: "SET", rate: r });
        items.push(b.id);
        lots.push(await assignToCatalog(ctx.editor, b.id, { catalogId: cat.id }));
      }
      const merged = await mergeLots(ctx.editor, { catalogId: cat.id, lotIds: lots.map((l) => l.id), keepLotId: lots[0]!.id });
      return { lotId: merged.lotId, items };
    };
    const uniform = await lotOf([null, null]);
    const byLot = await lotOf(["10", "30"]);
    const split = await lotOf(["10", "30", null]);
    const version = async (id: string) => (await db.lot.findUniqueOrThrow({ where: { id } })).compositionVersion;

    expect((await catalogFinanceIssues(ctx.org.id, cat.id)).map((i) => i.lotId).sort()).toEqual([byLot.lotId, split.lotId].sort());
    await setLotTerms(ctx.admin, byLot.lotId, { method: "LOT_RATE", rate: "18", compositionVersion: await version(byLot.lotId) });
    await expect(setLotTerms(ctx.admin, split.lotId, { method: "SPLIT", shares: Object.fromEntries(split.items.map((i) => [i, "30"])), compositionVersion: await version(split.lotId) })).rejects.toMatchObject({ code: "VALIDATION" });
    await setLotTerms(ctx.admin, split.lotId, { method: "SPLIT", shares: { [split.items[0]!]: "50", [split.items[1]!]: "25", [split.items[2]!]: "25" }, compositionVersion: await version(split.lotId) });
    expect(await catalogFinanceIssues(ctx.org.id, cat.id)).toEqual([]);
    // the books keep their own rates even though the lot has another one
    expect(await rateOf(byLot.items[0]!)).toEqual({ rate: 10, source: "CUSTOM" });

    await sell(uniform.lotId, "100");
    await sell(byLot.lotId, "100");
    await sell(split.lotId, "100.01");
    await finishSale(ctx.editor, cat.id, {});
    const [head] = (await listSettlements(ctx.admin, { consignorId: c, catalogId: cat.id })).settlements;
    const s = await getSettlement(ctx.admin, head!.id);
    expect(s.hammerTotal).toBe("300.01");
    const of = (lotId: string) => s.lines.filter((l) => l.lotId === lotId);
    expect(of(uniform.lotId)).toMatchObject([{ rate: "20", hammerPrice: "100.00", commissionAmount: "20.00", netAmount: "80.00" }]);
    expect(of(uniform.lotId)[0]!.books).toHaveLength(2);
    expect(of(byLot.lotId)).toMatchObject([{ rate: "18", netAmount: "82.00", rateSource: "LOT" }]);
    expect(of(split.lotId).map((l) => l.hammerPrice).sort()).toEqual(["25.00", "25.00", "50.01"]);
    expect(s.soldItems).toBe(7);
  });

  it("items that are not books settle the same way", async () => {
    const c = await consignor("15");
    const { item } = await createItem(ctx.editor, { title: "גביע כסף", itemType: "JUDAICA", consignorId: c });
    expect(await rateOf(item.id)).toEqual({ rate: 15, source: "DEFAULT" });
  });

  it("permissions: enforced in the services, nothing financial leaks to people without them", async () => {
    const c = await consignor("25");
    const b = await book(c);
    for (const user of [ctx.editor, ctx.photographer, ctx.viewer, ctx.warehouse]) {
      await expect(previewBulkCommission(user, c, { selection: { ids: [b.id] }, action: "SET", rate: "1" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(setAgreement(user, c, { rate: "1", expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(listSettlements(user)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(financeHistory(user, { consignorId: c })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(listDocuments(user, c)).rejects.toMatchObject({ code: "FORBIDDEN" });
      const rows = await listConsignorItems(user, c, { ckind: "custom" }, 1);
      // the commission filter is ignored and no commission is attached
      expect(rows.total).toBe(1);
      expect(rows.items[0]!.commission).toBeUndefined();
      expect((await consignorFigures(user, [c])).get(c)).toEqual({ items: 1, inStock: 1, sold: 0 });
    }
    // no ordinary item response carries a commission
    expect(JSON.stringify((await listInventory(ctx.photographer, { consignorId: c })).items, (_k, v) => (typeof v === "bigint" ? Number(v) : v))).not.toMatch(/commission|"rate"/i);
    const granted = { ...ctx.editor, extraPermissions: ["commission.view"] };
    expect((await listConsignorItems(granted, c, {}, 1)).items[0]!.commission).toMatchObject({ rate: "25" });
    await expect(setAgreement(granted, c, { rate: "1", expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const pdf = Buffer.from("%PDF-1.4 test");
    const doc = await addDocument(ctx.admin, c, { kind: "AGREEMENT", title: "הסכם", fileName: "a.pdf", bytes: pdf });
    await addDocument(ctx.admin, c, { kind: "AGREEMENT", title: "הסכם 2", fileName: "b.pdf", bytes: pdf, replacesId: doc.id });
    expect((await listDocuments(ctx.admin, c)).map((d) => d.replaced)).toEqual([false, true]);
    await expect(readDocument(ctx.photographer, doc.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await readDocument(ctx.admin, doc.id)).bytes.equals(pdf)).toBe(true);
    await expect(addDocument(ctx.admin, c, { kind: "AGREEMENT", title: "x", fileName: "x.exe", bytes: Buffer.from("MZ....") })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("a person limited to one auction house sees nothing of the other's settlements", async () => {
    const c = await consignor("25");
    const b = await book(c);
    const cat = await catalog();
    await sell((await assignToCatalog(ctx.editor, b.id, { catalogId: cat.id })).id, "100");
    await finishSale(ctx.editor, cat.id, {});
    const [s] = (await listSettlements(ctx.admin, { consignorId: c })).settlements;
    await approveSettlement(ctx.admin, s!.id, s!.version);
    const proof = await addDocument(ctx.admin, c, { kind: "PAYMENT", title: "אסמכתה", fileName: "p.pdf", bytes: Buffer.from("%PDF-1.4 p") });
    await recordSettlementPayment(ctx.admin, s!.id, { opId: randomUUID(), amount: "75", currency: "USD", paidAt: "2026-12-01", documentId: proof.id });
    const tavinOnly = { ...ctx.admin, houseIds: [ctx.house2.id] };
    expect((await listSettlements(tavinOnly, { consignorId: c })).settlements).toEqual([]);
    await expect(getSettlement(tavinOnly, s!.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(generateSettlements(tavinOnly, { catalogId: cat.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(readDocument(tavinOnly, proof.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await financeHistory(tavinOnly, { consignorId: c })).events.map((e) => e.action).filter((a) => a.startsWith("settlement.") || a === "payment.recorded")).toEqual([]);
    expect((await consignorFigures(tavinOnly, [c])).get(c)!.balances).toEqual([]);
  });

  it("stays quick with a thousand items", async () => {
    const c = await consignor("25");
    const base = Date.now();
    await db.inventoryItem.createMany({
      data: Array.from({ length: 1000 }, (_, i) => ({ organizationId: ctx.org.id, serial: BigInt(base % 1_000_000 + 100_000 + i), inventoryNumber: `P${base}-${i}`, barcode: `P${base}-${i}`, title: `המוני ${i}`, consignorId: c, requirements: {} })),
    });
    let t = Date.now();
    const list = await listConsignorItems(ctx.admin, c, {}, 3, 60);
    const listMs = Date.now() - t;
    expect(list).toMatchObject({ total: 1000 });
    t = Date.now();
    const { result } = await bulk(c, { selection: { all: true, filter: {}, exclude: [] }, action: "SET", rate: "12.5" });
    const bulkMs = Date.now() - t;
    expect(result.changed).toBe(1000);
    console.log(`1000 items: page ${listMs} ms, preview + apply ${bulkMs} ms`);
    expect(listMs).toBeLessThan(3000);
    expect(bulkMs).toBeLessThan(15_000);
  });
});
