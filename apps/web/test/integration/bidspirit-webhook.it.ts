import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { db } from "@/server/db";
import { orderLedger, recordPayment, releaseMany } from "@/server/services/sales";
import { advanceFulfilment, advanceMany, pickReport } from "@/server/services/picking";
import { createShipment, customerBooks } from "@/server/services/shipments";
import { listSold, shekelsOf } from "@/server/services/sales-views";
import { updateLot } from "@/server/services/lots";
import { createConsignor } from "@/server/services/consignors";
import { accountsOverview, consignorAccrued } from "@/server/finance/accounts";
import { updateItem } from "@/server/services/inventory";
import { setLotEnglish } from "@/server/services/english-text";
import { publishLockOfBook, publishLockOfLot, SOLD_LOCK_MESSAGE, unlockPublishedLot } from "@/server/services/publish-lock";
import { assignToCatalog } from "@/server/services/assignments";
import { createCatalog } from "@/server/services/catalogs";
import { setStartingPrice } from "@/server/services/lot-pricing";
import { connectionOfHouse, environmentOf, mockStoreOf, platformFor, saveConnection } from "@/server/bidspirit/connection";
import { dailyDue, lastPull, pullIfNeeded, runCustomerPull, DAY_MS, RETRY_AFTER_FAILURE_MS } from "@/server/bidspirit/customer-sync";
import { describeBuyer, groupUnrecorded } from "@/server/bidspirit/bills-check";
import { EVENT_KIND, RAW_KIND, receiveWebhook, recentDeliveries, recordDirectPurchases, replayKeptDeliveries, signForTest, soldItemsOfUpdate, verifySignature } from "@/server/bidspirit/webhook";
import { addVerifiedPhoto, createBook, hasDb, makeOrg } from "./helpers";

process.env.BIDSPIRIT_MOCK_DIR = path.resolve(__dirname, "../../.data/it-bidspirit-mock");

const SECRET = "whsec_test_secret";
const AUCTION = "555";

type Org = Awaited<ReturnType<typeof makeOrg>>;

async function lotWithExternal(org: Org, catalogId: string, saleId: string, title: string, externalId: string, index: string) {
  const { item } = await createBook(org.admin, { title, catalogHeadline: title, catalogDescription: title, opId: randomUUID() });
  await db.inventoryItem.update({ where: { id: item.id }, data: { photoStatus: "COMPLETED", photoCompletedAt: new Date(), aiStatus: "COMPLETED", aiCompletedAt: new Date() } });
  await addVerifiedPhoto(org.org.id, item.id);
  const lot = await assignToCatalog(org.admin, item.id, { catalogId });
  await setStartingPrice(org.admin, lot.id, { price: "100" });
  await db.externalLot.create({ data: { organizationId: org.org.id, saleId, lotId: lot.id, externalId, externalIndex: index, status: "SYNCED" } });
  return lot.id;
}

const sale = (over: Record<string, unknown> = {}) => ({
  saleId: "bill-31",
  source: "AUCTION",
  status: "PENDING_PAYMENT",
  currency: "USD",
  buyerRef: "u-4242",
  billNumber: 31,
  auction: { id: Number(AUCTION), number: "9" },
  items: [
    { itemId: 9001, lotNumber: "1", price: 250 },
    { itemId: 9002, lotNumber: "2", price: 1300.5 },
  ],
  ...over,
});

async function deliver(houseId: string, body: unknown, opts: { deliveryId?: string; secret?: string; t?: number } = {}) {
  const raw = JSON.stringify(body);
  return receiveWebhook(houseId, new Headers({ "x-bidspirit-signature-256": signForTest(opts.secret ?? SECRET, raw, opts.t), "x-bidspirit-delivery": opts.deliveryId ?? randomUUID() }), raw);
}

describe.skipIf(!hasDb)("Bidspirit webhook: a bill becomes sold lots with a buyer", () => {
  let org: Org;
  let catalogId: string;
  let lot1: string;
  let lot2: string;
  let lot3: string;

  beforeAll(async () => {
    org = await makeOrg("bs-webhook");
    catalogId = (await createCatalog(org.admin, { auctionHouseId: org.house.id, number: `W${Date.now() % 100000}`, name: "קטלוג התראות" })).id;
    await saveConnection(org.admin, org.house.id, { mode: "MOCK", webhookSecret: SECRET });
    const connection = (await connectionOfHouse(org.house.id))!;
    const ext = await db.externalSale.create({ data: { organizationId: org.org.id, catalogId, connectionId: connection.id, environment: environmentOf(connection), externalId: AUCTION, externalNumber: "9", currency: "USD" } });
    lot1 = await lotWithExternal(org, catalogId, ext.id, "ספר ראשון", "9001", "1");
    lot2 = await lotWithExternal(org, catalogId, ext.id, "ספר שני", "9002", "2");
    lot3 = await lotWithExternal(org, catalogId, ext.id, "ספר שלישי", "9003", "3");
  });

  it("checks the signature: wrong secret, stale time and missing header are refused", async () => {
    const raw = JSON.stringify({ notificationType: "TEST" });
    const now = Math.floor(Date.now() / 1000);
    expect(verifySignature(SECRET, signForTest(SECRET, raw, now), raw, now)).toBe(true);
    expect(verifySignature(SECRET, signForTest("other", raw, now), raw, now)).toBe(false);
    expect(verifySignature(SECRET, signForTest(SECRET, raw, now - 400), raw, now)).toBe(false);
    expect(verifySignature(SECRET, signForTest(SECRET, raw, now), raw + " ", now)).toBe(false);
    expect(verifySignature(SECRET, null, raw, now)).toBe(false);
    expect((await deliver(org.house.id, { notificationType: "TEST" }, { secret: "other" })).status).toBe(401);
    expect((await deliver(randomUUID(), { notificationType: "TEST" })).status).toBe(404);
    const ok = await deliver(org.house.id, { notificationType: "TEST" });
    expect(ok).toEqual({ status: 200, body: { success: true } });
  });

  it("keeps every delivery exactly as it came - good signature, bad signature, unknown kind, unreadable body", async () => {
    const rawRows = () => db.saleEvent.findMany({ where: { organizationId: org.org.id, kind: RAW_KIND }, orderBy: { createdAt: "asc" } });
    const before = (await rawRows()).length;
    const body = { notificationType: "ITEMS_UPDATED", weird: { nested: [1, 2, 3] } };
    const raw = JSON.stringify(body);
    const id = randomUUID();
    await deliver(org.house.id, body, { deliveryId: id });
    await deliver(org.house.id, { notificationType: "TEST" }, { secret: "other" });
    const badRaw = "{not json";
    const r = await receiveWebhook(org.house.id, new Headers({ "x-bidspirit-signature-256": signForTest(SECRET, badRaw), "x-bidspirit-delivery": randomUUID(), cookie: "secret" }), badRaw);
    expect(r.status).toBe(400);
    const rows = (await rawRows()).slice(before).map((x) => x.data as Record<string, unknown>);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ signatureValid: true, deliveryId: id, body: raw, replyStatus: 200, truncated: false });
    expect(rows[1]).toMatchObject({ signatureValid: false, replyStatus: 401 });
    expect(rows[2]).toMatchObject({ signatureValid: true, body: badRaw, replyStatus: 400 });
    expect((rows[2]!.headers as Record<string, string>).cookie).toBeUndefined();
    // the entries of the raw copies are not the ones the screen lists
    expect((await recentDeliveries(org.org.id)).some((d) => d.data.body !== undefined)).toBe(false);
  });

  it("records every lot of the bill as sold to the buyer, and opens the buyer when unknown", async () => {
    const r = await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale() });
    expect(r.status).toBe(200);
    for (const [lotId, price] of [[lot1, "250.00"], [lot2, "1300.50"]] as const) {
      const lot = await db.lot.findUniqueOrThrow({ where: { id: lotId } });
      expect(lot.commercialStatus).toBe("SOLD");
      const p = await db.purchase.findFirstOrThrow({ where: { lotId, status: "ACTIVE" } });
      expect(p.hammerPrice?.toFixed(2)).toBe(price);
      expect(p.customerId).toBeTruthy();
    }
    const buyer = await db.customerExternalIdentity.findFirstOrThrow({ where: { organizationId: org.org.id, system: "bidspirit", kind: "BUYER_ID", externalId: "4242" } });
    const customer = await db.customer.findUniqueOrThrow({ where: { id: buyer.customerId } });
    expect(customer.needsDetails).toBe(true);
    expect((await db.purchase.findMany({ where: { lotId: { in: [lot1, lot2] }, customerId: customer.id } })).length).toBe(2);
    // the unsold third lot is untouched
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot3 } })).commercialStatus).not.toBe("SOLD");
    const logged = await db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-31" } } });
    expect((logged.data as { summary: string }).summary).toContain("2 נרשמו כנמכרו");
  });

  it("a bill labelled in another currency is still recorded at its prices, and kept notices can be replayed", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lot9 = await lotWithExternal(org, catalogId, link.id, "ספר בשקלים", "9009", "9");
    const body = { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-77", currency: "ILS", buyerRef: "u-4242", items: [{ itemId: 9009, lotNumber: "9", price: 55 }] }) };
    const r = await deliver(org.house.id, body);
    expect(r.status).toBe(200);
    const p = await db.purchase.findFirstOrThrow({ where: { lotId: lot9, status: "ACTIVE" } });
    expect(p.hammerPrice?.toFixed(2)).toBe("55.00");
    const logged = await db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-77" } } });
    expect((logged.data as { billCurrency: string }).billCurrency).toBe("ILS");
    // replaying the kept notices changes nothing that is already recorded
    const before = await db.purchase.count({ where: { organizationId: org.org.id } });
    const dry = await replayKeptDeliveries(org.house.id, { since: new Date(Date.now() - 3_600_000), apply: false });
    expect(dry.bills).toBeGreaterThan(0);
    expect(dry.applied).toBe(0);
    const done = await replayKeptDeliveries(org.house.id, { since: new Date(Date.now() - 3_600_000), apply: true });
    expect(done.applied).toBe(done.bills);
    expect(await db.purchase.count({ where: { organizationId: org.org.id } })).toBe(before);
  });

  it("finds the winners whose bill never came: sold in Bidspirit, not recorded here, grouped by buyer; the end of a day is acknowledged", async () => {
    const sold = [
      { id: 1, itemIndex: "35", buyerId: 3220, soldPrice: 160 },
      { id: 2, itemIndex: "92", buyerId: 3220, soldPrice: 300 },
      { id: 3, itemIndex: "50", buyerId: 3341, soldPrice: 60 },
      { id: 4, itemIndex: "2", buyerId: 3975, soldPrice: 80 },
    ];
    const lotOf = new Map([["1", "L1"], ["2", "L2"], ["3", "L3"], ["4", "L4"]]);
    const groups = groupUnrecorded(sold, lotOf, new Set(["L4"]));
    expect([...groups.keys()]).toEqual(["3220", "3341"]);
    expect(groups.get("3220")).toMatchObject({ total: 460, lots: [{ lotNumber: "35" }, { lotNumber: "92" }] });
    const b = groups.get("3220")!;
    b.billState = "DRAFT";
    b.billId = "421";
    expect(describeBuyer(b)).toContain("בטיוטה");
    expect(describeBuyer(b)).toContain("35, 92");
    // a lot unknown here (no Bidspirit id on our side) counts as not recorded
    expect(groupUnrecorded([{ id: 9, itemIndex: "7", buyerId: 1, soldPrice: 5 }], new Map(), new Set()).get("1")?.lots).toHaveLength(1);
    const r = await deliver(org.house.id, { notificationType: "AUCTION_DAY_ENDED", auctionId: Number(AUCTION), auctionNumber: "9", endedDayIndex: 1 });
    expect(r).toEqual({ status: 200, body: { success: true } });
  });

  it("a paid bill writes one payment on the buyer's order for what AVOT charges; repeats add nothing; going back to unpaid or a refund never voids it", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lotP1 = await lotWithExternal(org, catalogId, link.id, "ספר ששולם א", "9101", "11");
    const lotP2 = await lotWithExternal(org, catalogId, link.id, "ספר ששולם ב", "9102", "12");
    const items = [{ itemId: 9101, lotNumber: "11", price: 100 }, { itemId: 9102, lotNumber: "12", price: 50 }];
    // the bill's amounts are shekels at 3.31: lots 496.5 (= 150 x 3.31), commission 124, tax 3.31, total 640 (a little more than the sum: a fee)
    const amounts = { items: 496.5, buyersPremium: 124, tax: 3.31, shipping: 0, total: 640 };
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-88", amounts, items }) });
    expect(await db.payment.count({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-88:" } } })).toBe(0);
    const paidSale = sale({ saleId: "bill-88", amounts, status: "PAID", paymentMethod: "CARD", statusTime: "2026-12-27T21:17:50.045Z", items });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: paidSale });
    const pays = await db.payment.findMany({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-88:" } } });
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ source: "IMPORT", status: "RECORDED", method: "כרטיס אשראי (ביטספיריט)" });
    // charged: hammer 150 + commission 124/3.31 = 37.46 + tax 3.31/3.31 = 1.00
    expect(pays[0]!.amount.toFixed(2)).toBe("188.46");
    expect(pays[0]!.reference).toContain("₪640");
    const bought = await db.purchase.findMany({ where: { lotId: { in: [lotP1, lotP2] }, status: "ACTIVE" }, orderBy: { hammerPrice: "desc" } });
    expect(bought.map((x) => x.hammerPrice?.toFixed(2))).toEqual(["100.00", "50.00"]);
    expect(bought.reduce((n, x) => n + Number(x.buyerPremium), 0).toFixed(2)).toBe("37.46");
    expect(bought.reduce((n, x) => n + Number(x.tax), 0).toFixed(2)).toBe("1.00");
    const p1 = await db.purchase.findFirstOrThrow({ where: { lotId: lotP1, status: "ACTIVE" } });
    const ledger = await orderLedger(db, p1.orderId);
    // the "נמכרו" dashboard: what was charged, what was paid (and in shekels as it was paid), and the counts
    const view = await listSold(org.admin, { catalogId });
    const mine = view.rows.filter((r) => r.lotId === lotP1 || r.lotId === lotP2);
    expect(mine).toHaveLength(2);
    expect(mine.every((r) => r.paidIls === "640.00")).toBe(true);
    expect(view.summary.paidIls.orders).toBeGreaterThanOrEqual(1);
    expect(Number(view.summary.paidAmount)).toBeGreaterThanOrEqual(188.46);
    expect(Number(view.summary.commissionTotal)).toBeGreaterThanOrEqual(37.46);
    expect(view.summary.paidLots + view.summary.partialLots + view.summary.unpaidLots).toBeLessThanOrEqual(view.summary.soldLots);
    expect(shekelsOf("חשבון 10432 · שולם ₪1,017.83 (כ-$307.5)")).toBe(1017.83);
    expect(shekelsOf("חשבון 7")).toBeNull();
    // payments settle an order's purchases in lot order (this buyer has other unpaid bills in the same order), so the order's paid total is what is checked
    expect(ledger.paid).toBe("188.46");
    // the same notice again (new delivery id), then back to unpaid (nothing voided), then a refund (the bill's payment is voided: the money is not there)
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: paidSale });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: sale({ saleId: "bill-88", status: "PENDING_PAYMENT", items }) });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: sale({ saleId: "bill-88", status: "REFUNDED", items }) });
    const after = await db.payment.findMany({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-88:" } } });
    expect(after).toHaveLength(1);
    expect(after[0]!.status).toBe("VOIDED");
    expect(after[0]!.voidedById).toBeNull();
    const logs = await db.saleEvent.findMany({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-88" } }, orderBy: { createdAt: "asc" } });
    const texts = logs.map((l) => (l.data as { summary: string }).summary);
    expect(texts.some((t) => t.includes("נרשם תשלום"))).toBe(true);
    expect(texts.some((t) => t.includes("חזר למצב ממתין לתשלום"))).toBe(true);
    expect(texts.some((t) => t.includes("בוטל אוטומטית") && t.includes("הוחזר"))).toBe(true);
    expect(lotP2).toBeTruthy();
  });

  it("a purchase recorded with the hammer only gets the bill's commission and tax later, and never over what is already known", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lotF = await lotWithExternal(org, catalogId, link.id, "ספר להשלמה", "9201", "21");
    const items = [{ itemId: 9201, lotNumber: "21", price: 200 }];
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-91", items }) });
    const first = await db.purchase.findFirstOrThrow({ where: { lotId: lotF, status: "ACTIVE" } });
    expect(first.buyerPremium).toBeNull();
    const amounts = { items: 662, buyersPremium: 165.5, tax: 0, shipping: 0, total: 827.5 };
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: sale({ saleId: "bill-91", amounts, items }) });
    const filled = await db.purchase.findUniqueOrThrow({ where: { id: first.id } });
    expect(filled.buyerPremium?.toFixed(2)).toBe("50.00");
    expect(filled.tax?.toFixed(2)).toBe("0.00");
    // a different amount in a later notice does not overwrite what is now known
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: sale({ saleId: "bill-91", amounts: { ...amounts, buyersPremium: 331 }, items }) });
    expect((await db.purchase.findUniqueOrThrow({ where: { id: first.id } })).buyerPremium?.toFixed(2)).toBe("50.00");
  });

  it("a payment this import wrote at the hammer only is brought up to the charge once the commission is read, never a payment a person wrote", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lotG = await lotWithExternal(org, catalogId, link.id, "ספר לתיקון תשלום", "9301", "31");
    const items = [{ itemId: 9301, lotNumber: "31", price: 100 }];
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-93", items }) });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: sale({ saleId: "bill-93", status: "PAID", paymentMethod: "CARD", items }) });
    const pay = () => db.payment.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-93:" } } });
    expect((await pay()).amount.toFixed(2)).toBe("100.00");
    const amounts = { items: 331, buyersPremium: 82.75, tax: 0, shipping: 0, total: 413.75 };
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: sale({ saleId: "bill-93", status: "PAID", paymentMethod: "CARD", amounts, items }) });
    expect((await db.purchase.findFirstOrThrow({ where: { lotId: lotG, status: "ACTIVE" } })).buyerPremium?.toFixed(2)).toBe("25.00");
    expect((await pay()).amount.toFixed(2)).toBe("125.00");
    // a person's own correction is left alone
    await db.payment.update({ where: { id: (await pay()).id }, data: { source: "MANUAL" } });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: sale({ saleId: "bill-93", status: "PAID", paymentMethod: "CARD", amounts: { ...amounts, buyersPremium: 0 }, items }) });
    expect((await pay()).amount.toFixed(2)).toBe("125.00");
  });

  it("a recorded sale goes to picking at once, paid or not; shipping waits for payment, and a paid one can ship", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lotR1 = await lotWithExternal(org, catalogId, link.id, "ספר לשחרור א", "9401", "41");
    const lotR2 = await lotWithExternal(org, catalogId, link.id, "ספר לשחרור ב", "9402", "42");
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-95", items: [{ itemId: 9401, lotNumber: "41", price: 40 }, { itemId: 9402, lotNumber: "42", price: 41 }] }) });
    const bought = await db.purchase.findMany({ where: { lotId: { in: [lotR1, lotR2] }, status: "ACTIVE" } });
    expect(bought).toHaveLength(2);
    // released by itself, with a pick task per book, although nothing is paid
    expect(bought.every((x) => x.releasedAt !== null && !x.releasedUnpaid)).toBe(true);
    expect(await db.pickTask.count({ where: { lotId: { in: [lotR1, lotR2] }, status: "OPEN" } })).toBe(2);
    // shipping needs payment
    const customerId = bought[0]!.customerId!;
    await expect(createShipment(org.admin, { customerId, purchaseIds: bought.map((x) => x.id) } as never)).rejects.toMatchObject({ details: { code: "UNPAID_SHIPMENT" } });
    const unpaidBooks = (await customerBooks(db, org.org.id, customerId)).filter((b) => bought.some((x) => x.id === b.purchaseId));
    expect(unpaidBooks.every((b) => !b.available && b.blockedReason === "טרם שולם")).toBe(true);
    // the release can be run again over them: nothing more happens
    expect(await releaseMany(org.admin, bought.map((x) => x.id))).toMatchObject({ released: 0, alreadyReleased: 2 });
    // paid in full (the order of this buyer holds other purchases too, so the whole due is paid)
    const ledger = await orderLedger(db, bought[0]!.orderId);
    await recordPayment(org.admin, bought[0]!.orderId!, { amount: ledger.due });
    const paidBooks = (await customerBooks(db, org.org.id, customerId)).filter((b) => bought.some((x) => x.id === b.purchaseId));
    expect(paidBooks.every((b) => b.available)).toBe(true);
  });

  it("the picking tag: one click picks every open book of the lot (off the shelf), the next click packs them; the report lists open books by shelf, not by buyer", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lotA = await lotWithExternal(org, catalogId, link.id, "ספר ליקוט א", "9801", "81");
    const lotB = await lotWithExternal(org, catalogId, link.id, "ספר ליקוט ב", "9802", "82");
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-98", items: [{ itemId: 9801, lotNumber: "81", price: 30 }, { itemId: 9802, lotNumber: "82", price: 31 }] }) });
    const report = await pickReport(org.org.id, { catalogIds: [catalogId] });
    const mine = report.filter((r) => r.title.startsWith("ספר ליקוט"));
    expect(mine).toHaveLength(2);
    expect(mine.every((r) => r.inventoryNumber && r.buyer)).toBe(true);
    // the whole report is in shelf order
    const keys = report.map((r) => r.location);
    expect(report.map((r, i) => r.seq === i + 1).every(Boolean)).toBe(true);
    expect(keys.filter((k) => k === "ללא מיקום").length === 0 || keys.lastIndexOf("ללא מיקום") === keys.length - 1 || keys.slice(keys.indexOf("ללא מיקום")).every((k) => k === "ללא מיקום")).toBe(true);
    const pa = await db.purchase.findFirstOrThrow({ where: { lotId: lotA, status: "ACTIVE" } });
    expect(await advanceFulfilment(org.admin, pa.id)).toMatchObject({ step: "picked", books: 1 });
    expect(await db.pickTask.count({ where: { lotId: lotA, status: "PICKED" } })).toBe(1);
    expect((await pickReport(org.org.id, { catalogIds: [catalogId] })).some((r) => r.title === "ספר ליקוט א")).toBe(false);
    expect(await advanceFulfilment(org.admin, pa.id)).toMatchObject({ step: "packed" });
    expect(await db.pickTask.count({ where: { lotId: lotA, status: "PACKED" } })).toBe(1);
    await expect(advanceFulfilment(org.admin, pa.id)).rejects.toThrow();
    // several lots in one confirmation: the lot with a book waiting is picked
    const pb = await db.purchase.findFirstOrThrow({ where: { lotId: lotB, status: "ACTIVE" } });
    const many = await advanceMany(org.admin, [pb.id]);
    expect(many.done).toEqual([{ purchaseId: pb.id, step: "picked" }]);
    expect(many.failed).toHaveLength(0);
  });

  it("a bill cancelled and replaced by one without a lot: that lot's purchase is cancelled and the lot is unsold again; the lot kept in the new bill stays sold; the cancelled bill alone changes nothing", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const keep = await lotWithExternal(org, catalogId, link.id, "נשאר בחשבון", "9811", "91");
    const drop = await lotWithExternal(org, catalogId, link.id, "הוחזר", "9812", "92");
    const items = [{ itemId: 9811, lotNumber: "91", price: 40 }, { itemId: 9812, lotNumber: "92", price: 30 }];
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-96", buyerRef: "u-4242", items }) });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", sale: sale({ saleId: "bill-96", buyerRef: "u-4242", status: "CANCELLED", items }) });
    // the cancelled bill alone undoes nothing
    expect(await db.purchase.count({ where: { lotId: { in: [keep, drop] }, status: "ACTIVE" } })).toBe(2);
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-97", buyerRef: "u-4242", items: [items[0]!] }) });
    expect(await db.purchase.count({ where: { lotId: keep, status: "ACTIVE" } })).toBe(1);
    const gone = await db.purchase.findFirstOrThrow({ where: { lotId: drop } });
    expect(gone.status).toBe("CANCELLED");
    expect((await db.lot.findUniqueOrThrow({ where: { id: drop } })).commercialStatus).toBe("ASSIGNED");
  });

  it("a sold lot and its book are locked for good - text, details, price, English text - for a manager too, with no opening; an unsold one stays editable", async () => {
    const book = (await db.lotMember.findFirstOrThrow({ where: { lotId: lot1, removedAt: null } })).inventoryItemId;
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot1 } })).commercialStatus).toBe("SOLD");
    const refused = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "FORBIDDEN", message: SOLD_LOCK_MESSAGE });
    await refused(updateLot(org.admin, lot1, { title: "שם חדש לספר שנמכר" } as never));
    await refused(updateLot(org.admin, lot1, { description: "תיאור חדש" } as never));
    await refused(setStartingPrice(org.admin, lot1, { price: "999" }));
    await refused(updateItem(org.admin, book, { title: "כותרת חדשה" } as never));
    await refused(updateItem(org.admin, book, { title: "כותרת של הצהרה עצמית" } as never, { selfApprove: { reason: "x" } }));
    await refused(updateItem(org.admin, book, { title: "עריכת יועץ" } as never, { consignorEdit: true }));
    await refused(setLotEnglish(org.admin, lot1, { title: "Sold title" } as never));
    await refused(unlockPublishedLot(org.admin, lot1, { approval: { email: org.admin.email, password: "whatever" } }));
    expect(await publishLockOfLot(org.admin, lot1)).toMatchObject({ open: false, sold: true });
    expect(await publishLockOfBook(org.admin, book)).toMatchObject({ open: false, sold: true });
    // the operational work after a sale is not content: the photography status / requirements of the lot stay possible
    await expect(updateLot(org.admin, lot1, { requirements: { cover: true } } as never)).resolves.toBeTruthy();
    // an unsold lot is as before
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const free = await lotWithExternal(org, catalogId, link.id, "ספר שלא נמכר", "9501", "51");
    await expect(updateLot(org.admin, free, { title: "שם חדש לספר חופשי" } as never)).resolves.toBeTruthy();
    expect(await publishLockOfLot(org.admin, free)).toBeNull();
  });

  it("the accounts: the buyers' commission and the consignors' commission are income, what the consignors are owed is apart, before any settlement exists", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const cons = await createConsignor(org.admin, { name: "מפקיד לחשבונות" });
    const lotC = await lotWithExternal(org, catalogId, link.id, "ספר של מפקיד", "9601", "61");
    const bookC = (await db.lotMember.findFirstOrThrow({ where: { lotId: lotC, removedAt: null } })).inventoryItemId;
    await db.inventoryItem.update({ where: { id: bookC }, data: { consignorId: cons.id } });
    await db.itemCommission.create({ data: { inventoryItemId: bookC, organizationId: org.org.id, rate: "20", source: "CUSTOM" } });
    const before = (await accountsOverview(org.admin, { catalogIds: [catalogId] })).totals;
    // the bill: lots 662 shekels = 200 dollars at 3.31, commission 165.50 = 50 dollars
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-98", amounts: { items: 662, buyersPremium: 165.5, tax: 0, shipping: 0, total: 827.5 }, items: [{ itemId: 9601, lotNumber: "61", price: 200 }] }) });
    const after = await accountsOverview(org.admin, { catalogIds: [catalogId] });
    const d = (k: keyof typeof before) => (Number(after.totals[k]) - Number(before[k])).toFixed(2);
    expect(d("hammer")).toBe("200.00");
    expect(d("buyerCommission")).toBe("50.00");
    expect(d("consignorCommission")).toBe("40.00");
    expect(d("consignorOwed")).toBe("160.00");
    expect(d("ownStock")).toBe("0.00");
    expect(d("income")).toBe("90.00");
    expect(d("buyerCharge")).toBe("250.00");
    expect(d("consignorOutstanding")).toBe("160.00");
    expect(after.rows).toHaveLength(1);
    expect(await accountsOverview(org.admin, { catalogIds: [randomUUID()] })).toMatchObject({ rows: [] });
    // what the consignor has earned shows before any settlement
    expect((await consignorAccrued(org.admin, [cons.id])).get(cons.id)).toMatchObject({ net: "160.00", commission: "40.00", lots: 1 });
  });

  it("settles a repeated delivery once, and a later one for the same bill changes nothing", async () => {
    const id = randomUUID();
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-32", items: [{ itemId: 9003, lotNumber: "3", price: 80 }] }) }, { deliveryId: id });
    const before = await db.purchase.count({ where: { organizationId: org.org.id } });
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-32", items: [{ itemId: 9003, lotNumber: "3", price: 80 }] }) }, { deliveryId: id });
    expect(await db.purchase.count({ where: { organizationId: org.org.id } })).toBe(before);
    // paid: the same sale with a new status
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: sale({ saleId: "bill-32", status: "PAID", items: [{ itemId: 9003, lotNumber: "3", price: 80 }] }) });
    expect(await db.purchase.count({ where: { organizationId: org.org.id } })).toBe(before);
    const last = await db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["status"], equals: "PAID" } } });
    expect((last.data as { summary: string }).summary).toContain("כבר היו רשומים");
  });

  it("never overwrites a different recorded deal, and never undoes anything for a cancelled bill", async () => {
    const r = await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", sale: sale({ saleId: "bill-31", status: "PAID", items: [{ itemId: 9001, lotNumber: "1", price: 999 }] }) });
    expect(r.status).toBe(200);
    expect((await db.purchase.findFirstOrThrow({ where: { lotId: lot1, status: "ACTIVE" } })).hammerPrice?.toFixed(2)).toBe("250.00");
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", sale: sale({ saleId: "bill-31", status: "CANCELLED" }) });
    expect((await db.purchase.findFirstOrThrow({ where: { lotId: lot1 } })).status).toBe("ACTIVE");
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot1 } })).commercialStatus).toBe("SOLD");
    const flagged = await db.saleEvent.findMany({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["needsAttention"], equals: true } } });
    expect(flagged.length).toBeGreaterThanOrEqual(2);
  });

  it("a bill refunded and replaced by a paid one: the refunded bill's payment is voided, the new bill's is the one that counts, and the refund stops waiting for a person", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lot = await lotWithExternal(org, catalogId, link.id, "ספר שהוחזר והוחלף", "9701", "71");
    const items = [{ itemId: 9701, lotNumber: "71", price: 100 }];
    const bill = (saleId: string, status: string) => sale({ saleId, billNumber: Number(saleId.replace(/\D/g, "")), status, buyerRef: "u-4242", items });
    // the buyer's order holds all of the buyer's bills: what counts is how much this lot's payment moves the total
    const paidOf = async (orderId: string) => Number((await orderLedger(db, orderId)).paid);
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: bill("bill-901", "PENDING_PAYMENT") });
    const purchase = await db.purchase.findFirstOrThrow({ where: { lotId: lot, status: "ACTIVE" } });
    const base = await paidOf(purchase.orderId!);
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: bill("bill-901", "PAID") });
    expect(await paidOf(purchase.orderId!)).toBe(base + 100);

    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: bill("bill-901", "REFUNDED") });
    expect(await paidOf(purchase.orderId!)).toBe(base);
    expect((await db.purchase.findUniqueOrThrow({ where: { id: purchase.id } })).status).toBe("ACTIVE"); // the lot is still sold
    const refund = () => db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-901" }, AND: { data: { path: ["status"], equals: "REFUNDED" } } } });
    // no live bill carries the lot yet: a person is asked
    expect(((await refund()).data as { needsAttention: boolean }).needsAttention).toBe(true);
    expect(await db.saleEvent.count({ where: { organizationId: org.org.id, kind: "PAYMENT_VOIDED", data: { path: ["saleId"], equals: "bill-901" } } })).toBe(1);

    // the replacement is paid: one payment counts, and the refund is settled
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: bill("bill-902", "PAID") });
    expect(await paidOf(purchase.orderId!)).toBe(base + 100);
    expect(await db.payment.count({ where: { organizationId: org.org.id, status: "RECORDED", OR: [{ externalId: { startsWith: "bidspirit:bill-901:" } }, { externalId: { startsWith: "bidspirit:bill-902:" } }] } })).toBe(1);
    const settled = (await refund()).data as { needsAttention: boolean; resolvedBy?: string; summary: string };
    expect(settled.needsAttention).toBe(false);
    expect(settled.resolvedBy).toBe("bill-902");
    expect(settled.summary).toContain("אין מה לטפל");
  });

  it("a bill cancelled before it was paid and replaced: nothing to void, nothing waits for a person once the replacement arrives; and a refunded bill paid again gets its payment back", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lot = await lotWithExternal(org, catalogId, link.id, "ספר שחשבונו הוחלף", "9702", "72");
    const items = [{ itemId: 9702, lotNumber: "72", price: 70 }];
    const bill = (saleId: string, status: string) => sale({ saleId, billNumber: Number(saleId.replace(/\D/g, "")), status, buyerRef: "u-4242", items });
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: bill("bill-911", "PENDING_PAYMENT") });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: bill("bill-911", "CANCELLED") });
    const cancelled = () => db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-911" }, AND: { data: { path: ["status"], equals: "CANCELLED" } } } });
    expect(((await cancelled()).data as { needsAttention: boolean }).needsAttention).toBe(true);
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: bill("bill-912", "PENDING_PAYMENT") });
    expect(((await cancelled()).data as { needsAttention: boolean }).needsAttention).toBe(false);
    expect((await db.purchase.findFirstOrThrow({ where: { lotId: lot, status: "ACTIVE" } })).hammerPrice?.toFixed(2)).toBe("70.00");

    // a bill refunded and then paid again: the payment is back, not doubled
    const lotC = await lotWithExternal(org, catalogId, link.id, "ספר שהוחזר ושולם שוב", "9703", "73");
    const itemsC = [{ itemId: 9703, lotNumber: "73", price: 60 }];
    const billC = (status: string) => sale({ saleId: "bill-921", billNumber: 921, status, buyerRef: "u-4242", items: itemsC });
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: billC("PENDING_PAYMENT") });
    const orderId = (await db.purchase.findFirstOrThrow({ where: { lotId: lotC, status: "ACTIVE" } })).orderId!;
    const baseC = Number((await orderLedger(db, orderId)).paid);
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: billC("PAID") });
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: billC("REFUNDED") });
    expect(Number((await orderLedger(db, orderId)).paid)).toBe(baseC);
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "REFUNDED", sale: billC("PAID") });
    expect(Number((await orderLedger(db, orderId)).paid)).toBe(baseC + 60);
    expect(await db.payment.count({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-921:" } } })).toBe(1);
  });

  it("a bill in shekels replaced by one in dollars with shipping: the lots are unchanged, nothing is charged for the shipping until it is paid, and then the payment holds the shipping apart from the books - divided into hammer, commission, tax and shipping", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const lotA = await lotWithExternal(org, catalogId, link.id, "ספר עם משלוח א", "9731", "91");
    const lotB = await lotWithExternal(org, catalogId, link.id, "ספר עם משלוח ב", "9732", "92");
    const items = [{ itemId: 9731, lotNumber: "91", price: 100 }, { itemId: 9732, lotNumber: "92", price: 40 }];
    // the first bill: in shekels at 3.31, commission 25%, no shipping
    const ils = (status: string) => sale({ saleId: "bill-931", billNumber: 931, status, currency: "ILS", buyerRef: "u-4242", items, amounts: { items: 463.4, buyersPremium: 115.85, tax: 0, shipping: 0, total: 579.25 } });
    // the replacement: in dollars, the same lots, 55 dollars of shipping added
    const usd = (status: string) => sale({ saleId: "bill-932", billNumber: 932, status, currency: "USD", buyerRef: "u-4242", items, amounts: { items: 140, buyersPremium: 35, tax: 0, shipping: 55, total: 230 } });
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: ils("PENDING_PAYMENT") });
    const purchase = await db.purchase.findFirstOrThrow({ where: { lotId: lotA, status: "ACTIVE" } });
    const orderId = purchase.orderId!;
    const dueBefore = (await orderLedger(db, orderId)).due;
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: ils("CANCELLED") });
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: usd("PENDING_PAYMENT") });
    // the lots are as they were; the bill carries the shipping in its log line, and nothing is paid yet
    expect((await db.purchase.findUniqueOrThrow({ where: { id: purchase.id } })).buyerPremium?.toFixed(2)).toBe("25.00");
    expect((await db.purchase.findFirstOrThrow({ where: { lotId: lotB, status: "ACTIVE" } })).buyerPremium?.toFixed(2)).toBe("10.00");
    const pendingLog = await db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-932" } } });
    expect((pendingLog.data as { shipping?: string; summary: string }).shipping).toBe("55.00");
    expect((pendingLog.data as { summary: string }).summary).toContain("משלוח של 55.00");
    expect(await db.payment.count({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-932:" } } })).toBe(0);
    // still owed for the books only: the shipping is not charged before it is paid
    expect((await orderLedger(db, orderId)).due).toBe(dueBefore);

    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PENDING_PAYMENT", sale: usd("PAID") });
    const pay = await db.payment.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-932:" } } });
    // 140 hammer + 35 commission + 0 tax + 55 shipping
    expect(pay.amount.toFixed(2)).toBe("230.00");
    expect(pay.shippingPart?.toFixed(2)).toBe("55.00");
    expect(pay.breakdown).toMatchObject({ hammer: "140.00", premium: "35.00", tax: "0.00", shipping: "55.00", total: "230.00", billTotal: 230, billCurrency: "USD" });
    // a bill in dollars is written in dollars (no shekel mark that would be read as shekels paid)
    expect(pay.reference).toContain("$230");
    expect(pay.reference).not.toContain("₪");
    expect(shekelsOf(pay.reference)).toBeNull();
    const paidLog = await db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-932" }, AND: { data: { path: ["status"], equals: "PAID" } } } });
    expect((paidLog.data as { summary: string }).summary).toContain("140.00 פטיש + 35.00 עמלה + 0.00 מס + 55.00 משלוח");

    // the shipping is a charge of its own, so it is not an overpayment, and the books are not underpaid by it
    const lg = await orderLedger(db, orderId);
    expect(lg.shipping).toBe("55.00");
    expect(lg.overpaid).toBeNull();
    // what is still owed fell by exactly the books (175): the shipping came in with its own charge
    expect(lg.due).toBe((Number(dueBefore) - 175).toFixed(2));
    // the accounts show it apart: collected for the delivery, not income
    const acc = (await accountsOverview(org.admin, { catalogIds: [catalogId] })).totals;
    expect(Number(acc.shippingCollected)).toBeGreaterThanOrEqual(55);

    // the same bill told again changes nothing; a cancelled bill takes the whole payment, shipping included
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: usd("PAID") });
    expect(await db.payment.count({ where: { organizationId: org.org.id, externalId: { startsWith: "bidspirit:bill-932:" } } })).toBe(1);
    await deliver(org.house.id, { notificationType: "SALE_STATUS_CHANGED", previousStatus: "PAID", sale: usd("REFUNDED") });
    const after = await orderLedger(db, orderId);
    expect(after.shipping).toBe("0.00");
    expect(after.paid).toBe((Number(lg.paid) - 230).toFixed(2));
  });

  it("a direct purchase (a lot sold after the sale, no bill yet): recorded as sold to its buyer at the sold price with commission and tax left empty, filled by the bill that comes later; a lot already sold here is left alone", async () => {
    const link = await db.externalSale.findFirstOrThrow({ where: { organizationId: org.org.id, externalId: AUCTION } });
    const connection = (await connectionOfHouse(org.house.id))!;
    const lotD = await lotWithExternal(org, catalogId, link.id, "ספר שנקנה ישירות", "9741", "95");
    const lotE = await lotWithExternal(org, catalogId, link.id, "ספר שכבר נמכר בחשבון", "9742", "96");
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-941", billNumber: 941, buyerRef: "u-4242", items: [{ itemId: 9742, lotNumber: "96", price: 30 }] }) });

    // the notice of the purchase carries the lot and the price, never the buyer: the lot is picked out of it
    const body = { notificationType: "ITEMS_UPDATED", auctionId: Number(AUCTION), itemIds: [9741], itemsByLanguage: { en: [{ startPrice: 50, soldBid: { price: 50, soldTime: 1 }, item: { id: 9741, itemIndex: "95", soldPrice: 50 } }], he: [{ startPrice: 50, soldBid: { price: 50, soldTime: 1 }, item: { id: 9741, itemIndex: "95", soldPrice: 50 } }] } };
    expect(soldItemsOfUpdate(body)).toEqual([{ itemId: "9741", lotNumber: "95", price: 50 }]);
    // an update of an unsold item has neither the price nor the winning bid
    expect(soldItemsOfUpdate({ itemsByLanguage: { en: [{ startPrice: 50, item: { id: 9741, itemIndex: "95" } }] } })).toEqual([]);
    const told = await deliver(org.house.id, body);
    expect(told.status).toBe(200);
    expect(((await db.saleEvent.findFirst({ where: { organizationId: org.org.id, kind: RAW_KIND }, orderBy: { createdAt: "desc" } }))!.data as { result: string }).result).toContain("קנייה ישירה על לוט 95");

    // the buyer is read from the catalog by the look; here that read is given: lot 95 to user 4242, and lot 96 which a bill already sold
    const r = await recordDirectPurchases(connection, AUCTION, [{ itemId: "9741", lotNumber: "95", price: 50, buyerId: "4242" }, { itemId: "9742", lotNumber: "96", price: 30, buyerId: "4242" }]);
    expect(r.recorded).toEqual(["9741"]);
    const p = await db.purchase.findFirstOrThrow({ where: { lotId: lotD, status: "ACTIVE" }, include: { customer: true } });
    expect(p.hammerPrice?.toFixed(2)).toBe("50.00");
    expect(p.buyerPremium).toBeNull();
    expect(p.tax).toBeNull();
    expect(p.source).toBe("IMPORT");
    expect((await db.lot.findUniqueOrThrow({ where: { id: lotD } })).commercialStatus).toBe("SOLD");
    expect((await db.purchase.findMany({ where: { lotId: lotE, status: "ACTIVE" } })).map((x) => x.externalTransactionId)).toEqual(["bidspirit:bill-941:9742"]);
    // the log says it was a direct purchase, and nothing waits for a person
    const log = await db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "direct-9741" } } });
    expect((log.data as { direct: boolean; needsAttention: boolean; summary: string }).direct).toBe(true);
    expect((log.data as { needsAttention: boolean }).needsAttention).toBe(false);
    expect((log.data as { summary: string }).summary).toContain("קנייה ישירה");
    // the order shows the charge as partial until the commission is known
    expect((await orderLedger(db, p.orderId!)).purchases.find((x) => x.id === p.id)?.incomplete).toBe(true);
    // looking again records nothing twice
    expect((await recordDirectPurchases(connection, AUCTION, [{ itemId: "9741", lotNumber: "95", price: 50, buyerId: "4242" }])).recorded).toEqual([]);
    expect(await db.purchase.count({ where: { lotId: lotD } })).toBe(1);

    // the bill comes later (hammer 50, commission 12.50 at 3.31 shekels): same lot, same buyer, same price - nothing doubled, commission and tax filled in
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-942", billNumber: 942, currency: "ILS", buyerRef: "u-4242", items: [{ itemId: 9741, lotNumber: "95", price: 50 }], amounts: { items: 165.5, buyersPremium: 41.38, tax: 0, shipping: 0, total: 206.88 } }) });
    const after = await db.purchase.findMany({ where: { lotId: lotD } });
    expect(after).toHaveLength(1);
    expect(after[0]!.buyerPremium?.toFixed(2)).toBe("12.50");
    expect(after[0]!.tax?.toFixed(2)).toBe("0.00");
    expect((await orderLedger(db, p.orderId!)).purchases.find((x) => x.id === p.id)?.incomplete).toBe(false);
  });

  it("ignores what it cannot place: another sale, a lot it never sent, a shop purchase, other events", async () => {
    const before = await db.purchase.count({ where: { organizationId: org.org.id } });
    expect((await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-40", auction: { id: 12345 } }) })).status).toBe(200);
    expect((await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-41", items: [{ itemId: 777, lotNumber: "77", price: 5 }] }) })).status).toBe(200);
    expect((await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "shop-5", source: "SHOP", auction: null }) })).status).toBe(200);
    expect((await deliver(org.house.id, { notificationType: "ITEMS_UPDATED", itemIds: [1] })).status).toBe(200);
    expect(await db.purchase.count({ where: { organizationId: org.org.id } })).toBe(before);
    const noLot = await db.saleEvent.findFirstOrThrow({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["saleId"], equals: "bill-41" } } });
    expect((noLot.data as { lots: { outcome: string }[] }).lots[0]!.outcome).toBe("NO_LOT");
  });

  it("matches a buyer that is already a customer", async () => {
    const existing = await db.customer.create({ data: { organizationId: org.org.id, number: 900, name: "לקוח קיים", addresses: [] } });
    await db.customerExternalIdentity.create({ data: { organizationId: org.org.id, customerId: existing.id, system: "bidspirit", context: "", kind: "BUYER_ID", externalId: "5151" } });
    const { item } = await createBook(org.admin, { title: "ספר רביעי", catalogHeadline: "ד", catalogDescription: "ד", opId: randomUUID() });
    await db.inventoryItem.update({ where: { id: item.id }, data: { photoStatus: "COMPLETED", photoCompletedAt: new Date(), aiStatus: "COMPLETED", aiCompletedAt: new Date() } });
    await addVerifiedPhoto(org.org.id, item.id);
    const lot = await assignToCatalog(org.admin, item.id, { catalogId });
    const ext = await db.externalSale.findFirstOrThrow({ where: { catalogId } });
    await db.externalLot.create({ data: { organizationId: org.org.id, saleId: ext.id, lotId: lot.id, externalId: "9004", externalIndex: "4", status: "SYNCED" } });
    await deliver(org.house.id, { notificationType: "SALE_CREATED", sale: sale({ saleId: "bill-50", buyerRef: "u-5151", items: [{ itemId: 9004, lotNumber: "4", price: 60 }] }) });
    const p = await db.purchase.findFirstOrThrow({ where: { lotId: lot.id, status: "ACTIVE" } });
    expect(p.customerId).toBe(existing.id);
    expect((await db.customer.findMany({ where: { organizationId: org.org.id } })).filter((c) => c.name.startsWith("קונה ביטספיריט")).length).toBe(1);
  });

  it("never runs without a live connection, leaves no trace, and resumes by itself once connected", async () => {
    const connection = (await connectionOfHouse(org.house.id))!;
    const pulls = () => db.saleEvent.count({ where: { organizationId: org.org.id, kind: EVENT_KIND, data: { path: ["event"], equals: "CUSTOMER_PULL" } } });
    const placeholder = await db.customer.findFirstOrThrow({ where: { organizationId: org.org.id, name: "קונה ביטספיריט 4242" } });
    const store = mockStoreOf(connection.id);
    const state = store.read();
    state.sellers = [{ id: 4242, firstName: "ישראל", lastName: "ישראלי", email: "buyer4242@example.test", phone: "0501234567" }];
    store.write(state);
    const requestsBefore = JSON.stringify(store.read().searches ?? {});

    // 1. the connection needs a person: nothing runs, nothing is written, Bidspirit is not asked
    await db.platformConnection.update({ where: { id: connection.id }, data: { status: "MFA_REQUIRED", statusMessage: "נדרש קוד" } });
    expect(await pullIfNeeded(org.org.id, org.house.id)).toBe("daily");
    await runCustomerPull(org.org.id, org.house.id, "after-sale");
    expect(await pulls()).toBe(0);
    expect(JSON.stringify(store.read().searches ?? {})).toBe(requestsBefore);
    expect((await db.customer.findUniqueOrThrow({ where: { id: placeholder.id } })).name).toBe("קונה ביטספיריט 4242");

    // 2. status fine but no live session: it does not sign in by itself, no trace, the status is not touched
    await db.platformConnection.update({ where: { id: connection.id }, data: { status: "OK", statusMessage: null, sessionEnc: null } });
    await runCustomerPull(org.org.id, org.house.id, "daily");
    expect(await pulls()).toBe(0);
    expect(JSON.stringify(store.read().searches ?? {})).toBe(requestsBefore);
    expect((await db.platformConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("OK");

    // 3. a person connects (a live session): the hourly check finds the waiting buyer and fills the person in
    await platformFor((await connectionOfHouse(org.house.id))!, { writes: false, interactive: true }).client.login();
    expect(await pullIfNeeded(org.org.id, org.house.id)).toBe("daily");
    const filled = await db.customer.findUniqueOrThrow({ where: { id: placeholder.id } });
    expect(filled.name).toBe("ישראל ישראלי");
    expect(filled.email).toBe("buyer4242@example.test");
    expect(filled.needsDetails).toBe(false);
    expect(await db.customerExternalIdentity.count({ where: { organizationId: org.org.id, system: "bidspirit", kind: "BUYER_ID", externalId: "4242" } })).toBe(1);
    expect((await lastPull(org.org.id, "daily"))?.ok).toBe(true);
    expect(await pulls()).toBe(1);
    // nothing waits and the day is not over: the next hourly check does nothing
    expect(await pullIfNeeded(org.org.id, org.house.id)).toBe(null);
  });

  it("decides when the daily look is due: a day after a success, an hour after a failure", () => {
    const at = new Date("2026-12-20T10:00:00Z");
    const later = (ms: number) => new Date(at.getTime() + ms);
    expect(dailyDue(null)).toBe(true);
    expect(dailyDue({ at, ok: true }, later(DAY_MS - 1000))).toBe(false);
    expect(dailyDue({ at, ok: true }, later(DAY_MS))).toBe(true);
    expect(dailyDue({ at, ok: false }, later(RETRY_AFTER_FAILURE_MS - 1000))).toBe(false);
    expect(dailyDue({ at, ok: false }, later(RETRY_AFTER_FAILURE_MS))).toBe(true);
  });
});
