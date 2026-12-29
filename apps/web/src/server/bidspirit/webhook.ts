import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db, type Tx } from "../db";
import { asJson } from "../json";
import { log } from "../log";
import { AppError } from "../errors";
import type { DevicePrincipal } from "../auth/principal";
import { attachIdentities, createCustomerTx, matchCustomer } from "../services/customers";
import { cancelPurchaseTx, recordSaleTx } from "../services/sales";
import { addMoney, cmpMoney } from "@/lib/money";
import { connectionOfHouse, environmentOf, webhookSecretOf } from "./connection";
import { EVENT_KIND, RAW_KIND } from "./events";
import { requestCustomerPull } from "./customer-sync";
import { requestBillsCheck } from "./bills-check";

/*
 * Bidspirit tells us about a sale the moment a bill is issued or changes. Nothing here asks Bidspirit anything: the
 * delivery carries the sale (which lots, at what price, to which buyer), and only what is certain is written:
 *   - a lot that this catalog sent to Bidspirit (its Bidspirit id is known) becomes SOLD with the price;
 *   - the buyer is the customer with that Bidspirit user id ("u-1234" -> 1234), opened (marked "needs details") when
 *     the person is not in the customer list yet - a later one-time pull of the users fills in the rest;
 *   - a recorded deal is never overwritten by a delivery: a different buyer or price than what is recorded is written to
 *     the log for a person to decide. A cancelled or refunded bill voids only the payment THIS import wrote for it (the
 *     money is not there any more); the purchases stay, and the log asks for a person only when a lot is left with no live bill.
 * Every delivery that concerns a sale leaves one entry in the sale log (kind BIDSPIRIT_SALE), so what arrived and what
 * was done with it can be seen afterwards. Deliveries about anything else are acknowledged and not stored (our own
 * writes to the sale make Bidspirit send "lots updated" all the time).
 */

export { EVENT_KIND, RAW_KIND };
const TOLERANCE_SECONDS = 300;

/** t=<unix>,v1=<hex> over `${t}.${rawBody}`; a stale timestamp is refused as well */
export function verifySignature(secret: string, header: string | null, rawBody: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => { const i = p.indexOf("="); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isFinite(t) || !v1 || !/^[0-9a-f]+$/i.test(v1)) return false;
  if (Math.abs(nowSeconds - t) > TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const signForTest = (secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex")}`;

const saleSchema = z.object({
  saleId: z.string(),
  source: z.string().optional(),
  status: z.string(),
  currency: z.string().nullish(),
  buyerRef: z.union([z.string(), z.number()]).nullish(),
  billNumber: z.union([z.string(), z.number()]).nullish(),
  amounts: z.object({ items: z.number().nullish(), buyersPremium: z.number().nullish(), tax: z.number().nullish(), shipping: z.number().nullish(), total: z.number().nullish() }).passthrough().nullish(),
  paymentMethod: z.string().nullish(),
  statusTime: z.string().nullish(),
  auction: z.object({ id: z.union([z.string(), z.number()]) }).passthrough().nullish(),
  items: z.array(z.object({ itemId: z.union([z.string(), z.number()]), lotNumber: z.union([z.string(), z.number()]).nullish(), price: z.number().nullish() })).default([]),
});
const bodySchema = z.object({ notificationType: z.string(), sale: saleSchema.optional(), previousStatus: z.string().nullish() }).passthrough();

type Outcome = "SOLD" | "UNCHANGED" | "CONFLICT" | "NO_LOT" | "NO_PRICE";
interface LotResult {
  itemId: string;
  lotNumber: string | null;
  outcome: Outcome;
  lotId?: string;
  purchaseId?: string;
  price?: string;
  message?: string;
}

/** "u-1234" is user 1234; anything else is used as it is */
export const buyerIdOf = (ref: string | number | null | undefined): string | null => {
  if (ref === null || ref === undefined || ref === "") return null;
  const s = String(ref);
  return /^u-(\d+)$/.exec(s)?.[1] ?? s;
};

/** the actor written in the history for what a delivery did (the history column is a plain uuid, not tied to a device row) */
const WEBHOOK_ACTOR_ID = "b1d5b1f7-0000-4000-8000-000000000001";
const systemPrincipal = (organizationId: string): DevicePrincipal => ({ kind: "device", deviceId: WEBHOOK_ACTOR_ID, organizationId, deviceName: "ביטספיריט" });

export interface WebhookReply {
  status: number;
  body: Record<string, unknown>;
}

const RAW_MAX_BYTES = 512 * 1024;
const RAW_BAD_SIGNATURE_MAX_BYTES = 16 * 1024;
const RAW_BAD_SIGNATURE_PER_HOUR = 100;
const HIDDEN_HEADERS = new Set(["cookie", "authorization", "x-forwarded-for", "x-real-ip", "forwarded"]);

/**
 * Every delivery that reaches a known house is kept exactly as it came (headers and the body text as received) in its
 * own log entry (kind BIDSPIRIT_RAW), before anything is read from it - whether the signature was good or not, whether
 * we understood it or not, and whether it was processed or not. This is the record to go back to when a notice turns out
 * to look different from what was expected: the entry says what came, what we answered and what happened to it.
 * Nothing reads these entries to act on them; they only wait to be looked at (or replayed by a person).
 */
async function keepRaw(orgId: string, headers: Headers, rawBody: string, signatureValid: boolean): Promise<string | null> {
  try {
    if (!signatureValid) {
      const recent = await db.saleEvent.count({ where: { organizationId: orgId, kind: RAW_KIND, createdAt: { gte: new Date(Date.now() - 3_600_000) }, data: { path: ["signatureValid"], equals: false } } });
      if (recent >= RAW_BAD_SIGNATURE_PER_HOUR) return null;
    }
    const cap = signatureValid ? RAW_MAX_BYTES : RAW_BAD_SIGNATURE_MAX_BYTES;
    const bytes = Buffer.byteLength(rawBody, "utf8");
    const kept: Record<string, string> = {};
    headers.forEach((v, k) => { if (!HIDDEN_HEADERS.has(k.toLowerCase())) kept[k.toLowerCase()] = v; });
    const row = await db.saleEvent.create({
      data: {
        organizationId: orgId,
        kind: RAW_KIND,
        data: asJson({
          receivedAt: new Date().toISOString(),
          signatureValid,
          event: headers.get("x-bidspirit-event"),
          deliveryId: headers.get("x-bidspirit-delivery"),
          headers: kept,
          bodyBytes: bytes,
          truncated: bytes > cap,
          body: bytes > cap ? rawBody.slice(0, cap) : rawBody,
        }),
      },
      select: { id: true },
    });
    return row.id;
  } catch (err) {
    // keeping the copy must never stop the delivery from being handled
    log.error("bidspirit webhook: raw copy not kept", { err });
    return null;
  }
}

async function noteReply(rawId: string | null, reply: WebhookReply, extra: Record<string, unknown> = {}) {
  if (!rawId) return;
  try {
    const row = await db.saleEvent.findUnique({ where: { id: rawId }, select: { data: true } });
    await db.saleEvent.update({ where: { id: rawId }, data: { data: asJson({ ...((row?.data as Record<string, unknown> | null) ?? {}), ...extra, replyStatus: reply.status, repliedAt: new Date().toISOString() }) } });
  } catch (err) {
    log.error("bidspirit webhook: reply not noted", { err });
  }
}

export async function receiveWebhook(houseId: string, headers: Headers, rawBody: string): Promise<WebhookReply> {
  if (!/^[0-9a-f-]{36}$/i.test(houseId)) return { status: 404, body: { success: false } };
  const connection = await connectionOfHouse(houseId);
  const secret = connection ? webhookSecretOf(connection) : null;
  if (!connection || !secret) return { status: 404, body: { success: false } };
  const valid = verifySignature(secret, headers.get("x-bidspirit-signature-256"), rawBody);
  const rawId = await keepRaw(connection.organizationId, headers, rawBody, valid);
  if (!valid) {
    const reply = { status: 401, body: { success: false } };
    await noteReply(rawId, reply, { result: "חתימה לא תקינה: נדחתה" });
    return reply;
  }
  let reply: WebhookReply;
  let result: string;
  try {
    ({ reply, result } = await processDelivery(connection, houseId, headers, rawBody));
  } catch (err) {
    log.error("bidspirit webhook failed", { err });
    reply = { status: 500, body: { success: false } };
    result = "שגיאה בעיבוד: נענה בכישלון, ביטספיריט ישלח שוב";
  }
  await noteReply(rawId, reply, { result });
  return reply;
}

async function processDelivery(connection: NonNullable<Awaited<ReturnType<typeof connectionOfHouse>>>, houseId: string, headers: Headers, rawBody: string): Promise<{ reply: WebhookReply; result: string }> {
  const ok = (result: string) => ({ reply: { status: 200, body: { success: true } }, result });
  let parsed: z.infer<typeof bodySchema>;
  try {
    parsed = bodySchema.parse(JSON.parse(rawBody));
  } catch {
    return { reply: { status: 400, body: { success: false } }, result: "גוף לא מובן: נדחה" };
  }
  const type = parsed.notificationType;
  const deliveryId = headers.get("x-bidspirit-delivery");
  if (type === "TEST") {
    await db.saleEvent.create({ data: { organizationId: connection.organizationId, kind: EVENT_KIND, data: asJson({ deliveryId, event: "TEST", summary: "אירוע בדיקה התקבל והחתימה אומתה" }) } });
    return ok("אירוע בדיקה");
  }
  if (type === "AUCTION_DAY_ENDED") {
    // the bills of the day are issued around now: look soon (and again later) for winners whose bill did not come
    const auctionId = (parsed as { auctionId?: string | number }).auctionId;
    if (auctionId !== undefined && auctionId !== null) requestBillsCheck(connection.organizationId, houseId, String(auctionId));
    return ok("סיום יום מכירה: נקבעה בדיקת חשבונות");
  }
  if (type === "ITEMS_UPDATED") {
    // a lot sold after the sale (a direct purchase) comes with its price but not its buyer: the buyer is read from the catalog, and the lot is recorded without waiting for a bill
    const sold = soldItemsOfUpdate(parsed);
    const auctionId = (parsed as { auctionId?: string | number }).auctionId;
    if (sold.length && auctionId !== undefined && auctionId !== null) {
      const { requestDirectSaleLook } = await import("./direct-sales");
      requestDirectSaleLook(connection.organizationId, houseId, String(auctionId), sold);
      return ok(`קנייה ישירה על ${sold.map((i) => `לוט ${i.lotNumber ?? "?"}`).join(", ")}: נקבעה בדיקת הקונה`);
    }
    return ok(`סוג ${type}: אושר ולא טופל`);
  }
  if ((type !== "SALE_CREATED" && type !== "SALE_STATUS_CHANGED") || !parsed.sale) return ok(`סוג ${type}: אושר ולא טופל`);

  // the same delivery arrives again after a failed answer: it is settled once
  if (deliveryId) {
    const done = await db.saleEvent.findFirst({ where: { organizationId: connection.organizationId, kind: EVENT_KIND, data: { path: ["deliveryId"], equals: deliveryId } }, select: { id: true } });
    if (done) return ok("משלוח שכבר טופל: אושר");
  }

  // an error here is not caught: the caller answers with failure and Bidspirit sends it again (after 1, 5, 30 minutes, 2 and 12 hours)
  const { openedBuyer } = await applySale(connection.organizationId, environmentOf(connection), connection.id, deliveryId, type, parsed.sale, parsed.previousStatus ?? null);
  // a buyer we did not know was opened with a placeholder name: one look at the newest users fills the person in
  if (openedBuyer) requestCustomerPull(connection.organizationId, houseId);
  return ok("טופל");
}


/**
 * What the bill charged on top of the hammer prices, in dollars. The bill's amounts are in shekels at the bill's own rate,
 * which the notice does not name but gives away: the lots' total in shekels over the hammer prices' total. The buyer's
 * commission and the tax are split over the lots by hammer price (the last lot takes the cent that is left). A bill
 * without usable amounts gives null and everything stays hammer only.
 */
export interface BillMoney {
  rate: number;
  premiumUsd: number;
  taxUsd: number;
  /** what the bill charges for delivery, in dollars (0 when it has none) */
  shippingUsd: number;
  totalUsd: number;
  hammerSum: number;
}
export function billMoney(sale: { amounts?: { items?: number | null; buyersPremium?: number | null; tax?: number | null; shipping?: number | null; total?: number | null } | null; items: { price?: number | null }[] }): BillMoney | null {
  const a = sale.amounts;
  const hammerSum = sale.items.reduce((n, i) => n + (i.price ?? 0), 0);
  if (!a || !a.items || a.items <= 0 || hammerSum <= 0) return null;
  const rate = a.items / hammerSum;
  if (!Number.isFinite(rate) || rate < 0.5 || rate > 20) return null;
  const usd = (v: number | null | undefined) => Math.round(((v ?? 0) / rate) * 100) / 100;
  return { rate, premiumUsd: usd(a.buyersPremium), taxUsd: usd(a.tax), shippingUsd: usd(a.shipping), totalUsd: usd(a.total ?? a.items), hammerSum };
}
/** a share of `total` (dollars) for each weight, to the cent, the last share taking what is left */
export function splitByWeight(total: number, weights: number[]): number[] {
  const sum = weights.reduce((n, w) => n + w, 0);
  if (sum <= 0) return weights.map(() => 0);
  let left = Math.round(total * 100);
  return weights.map((w, i) => {
    const part = i === weights.length - 1 ? left : Math.round((total * 100 * w) / sum);
    left -= part;
    return part / 100;
  });
}

const PAYMENT_METHOD_LABEL: Record<string, string> = { CARD: "כרטיס אשראי (ביטספיריט)", OTHER: "ביטספיריט - אחר", BANK_TRANSFER: "העברה בנקאית (ביטספיריט)" };

/**
 * A bill that Bidspirit reports PAID is paid in full: one payment is written on the buyer's order for what AVOT charges
 * for the bill's lots (hammer, and commission/tax where known) - never the bill's own amounts, which are in shekels at
 * the bill's rate. It is written once per bill and order (the external id is the bill), so a repeated or later notice
 * adds nothing. A bill that goes back to unpaid never voids a payment by itself; one that is cancelled or refunded voids the
 * payment this import wrote for it (voidBillPayments), and the same bill paid again brings that payment back.
 */
/** "bill 10432 · paid ₪1017.83 (about $307.5)": what the buyer actually paid, in the currency it was paid in */
function billReference(sale: z.infer<typeof saleSchema>, money: BillMoney | null): string {
  const total = sale.amounts?.total;
  // the bill's amounts are in dollars when they equal the hammer prices (rate 1); the shekel mark and the dollar equivalent are for a bill in shekels
  const inDollars = money ? Math.abs(money.rate - 1) < 0.01 : sale.currency === "USD";
  return `חשבון ${sale.billNumber ?? sale.saleId}${total != null ? (inDollars ? ` · שולם $${total}` : ` · שולם ₪${total}${money ? ` (כ-$${money.totalUsd})` : ""}`) : ""}`;
}

/** ": 140.00 פטיש + 35.00 עמלה + 0.00 מס + 55.00 משלוח" - the division of a payment in a line of the log */
export function paymentParts(b: PaymentBreakdown | undefined): string {
  if (!b) return "";
  return `: ${b.hammer} פטיש + ${b.premium} עמלה + ${b.tax} מס + ${b.shipping} משלוח`;
}

/** how one payment divides, in dollars: what the books cost (hammer, commission, tax) and what the delivery cost */
export interface PaymentBreakdown {
  hammer: string;
  premium: string;
  tax: string;
  shipping: string;
  total: string;
  billTotal: number | null;
  billCurrency: string | null;
}

async function recordBillPaid(tx: Tx, orgId: string, sale: z.infer<typeof saleSchema>, results: LotResult[], customerId: string, catalogId: string, money: BillMoney | null): Promise<{ amount: string; created: boolean; corrected?: boolean; breakdown?: PaymentBreakdown } | null> {
  const ids = results.filter((r) => (r.outcome === "SOLD" || r.outcome === "UNCHANGED") && r.purchaseId).map((r) => r.purchaseId!);
  if (!ids.length) return null;
  const purchases = await tx.purchase.findMany({ where: { id: { in: ids }, status: "ACTIVE", orderId: { not: null } }, select: { orderId: true, hammerPrice: true, buyerPremium: true, tax: true } });
  const orderId = purchases[0]?.orderId;
  if (!orderId) return null;
  const externalId = `bidspirit:${sale.saleId}:${orderId}`;
  // what AVOT charges for these lots: hammer, and the commission and tax taken from the bill
  const mine = purchases.filter((p) => p.orderId === orderId);
  const hammer = addMoney(...mine.map((p) => p.hammerPrice?.toFixed(2)));
  const premium = addMoney(...mine.map((p) => p.buyerPremium?.toFixed(2)));
  const taxSum = addMoney(...mine.map((p) => p.tax?.toFixed(2)));
  // the delivery the buyer paid for on this bill: part of what was paid, kept apart from the books
  const shipping = money && money.shippingUsd > 0 ? money.shippingUsd.toFixed(2) : "0.00";
  const amount = addMoney(hammer, premium, taxSum, shipping);
  const breakdown: PaymentBreakdown = { hammer, premium, tax: taxSum, shipping, total: amount, billTotal: sale.amounts?.total ?? null, billCurrency: sale.currency ?? null };
  const shippingPart = cmpMoney(shipping, "0.00") > 0 ? shipping : null;
  const existing = await tx.payment.findFirst({ where: { organizationId: orgId, externalId }, select: { id: true, amount: true, source: true, status: true, reference: true, voidedById: true, shippingPart: true, breakdown: true } });
  // voided by the cancel / refund of this very bill (no person did it): the bill is paid again, so the payment stands again
  if (existing && existing.status === "VOIDED" && existing.source === "IMPORT" && !existing.voidedById && cmpMoney(amount, "0.00") > 0) {
    await tx.payment.update({ where: { id: existing.id }, data: { status: "RECORDED", amount, reference: billReference(sale, money), shippingPart, breakdown: asJson(breakdown), voidedAt: null, voidReason: null } });
    await tx.saleEvent.create({ data: { organizationId: orgId, customerId, catalogId, kind: "PAYMENT", data: asJson({ paymentId: existing.id, amount, source: "bidspirit", saleId: sale.saleId, restored: true }) } });
    return { amount, created: true, breakdown };
  }
  if (existing) {
    // written by this import before the commission and tax were known: brought up to the charge now (never a payment a person wrote or voided)
    const ref = billReference(sale, money);
    const lacksShekels = !!sale.amounts?.total && !/[₪$]\d/.test(existing.reference ?? "");
    const shippingChanged = cmpMoney(existing.shippingPart?.toFixed(2) ?? "0.00", shipping) !== 0;
    if (existing.source === "IMPORT" && existing.status === "RECORDED" && cmpMoney(amount, "0.00") > 0 && (cmpMoney(existing.amount.toFixed(2), amount) !== 0 || lacksShekels || shippingChanged || existing.breakdown === null)) {
      const changed = cmpMoney(existing.amount.toFixed(2), amount) !== 0;
      await tx.payment.update({ where: { id: existing.id }, data: { amount, reference: ref, shippingPart, breakdown: asJson(breakdown) } });
      return changed ? { amount, created: false, corrected: true, breakdown } : { amount: "", created: false };
    }
    return { amount: "", created: false };
  }
  if (cmpMoney(amount, "0.00") <= 0) return null;
  const at = sale.statusTime ? new Date(sale.statusTime) : null;
  const method = (sale.paymentMethod && PAYMENT_METHOD_LABEL[sale.paymentMethod]) || (sale.paymentMethod ? `ביטספיריט - ${sale.paymentMethod}` : "ביטספיריט");
  // the bill's own total (shekels) stays visible in the reference; anything above AVOT's charge (shipping, a card fee) is not part of the order
  const pay = await tx.payment.create({ data: { organizationId: orgId, orderId, amount, paidAt: at && !Number.isNaN(at.getTime()) ? at : new Date(), method, reference: billReference(sale, money), source: "IMPORT", externalId, shippingPart, breakdown: asJson(breakdown) } });
  await tx.saleEvent.create({ data: { organizationId: orgId, customerId, catalogId, kind: "PAYMENT", data: asJson({ paymentId: pay.id, amount, method, source: "bidspirit", saleId: sale.saleId, billTotalIls: sale.amounts?.total ?? null, breakdown }) } });
  return { amount, created: true, breakdown };
}

async function applySale(orgId: string, environment: string, connectionId: string, deliveryId: string | null, event: string, sale: z.infer<typeof saleSchema>, previousStatus: string | null, opts: { direct?: boolean } = {}): Promise<{ openedBuyer: boolean }> {
  const base = { deliveryId, event, saleId: sale.saleId, status: sale.status, previousStatus, billNumber: sale.billNumber ?? null, buyerRef: sale.buyerRef ?? null,
    // the currency written on the bill is only kept in the log: Bidspirit labels this house's bills ILS while the prices are the dollar prices of the sale, so it is not a reason to refuse
    billCurrency: sale.currency ?? null };
  const note = (catalogId: string | null, customerId: string | null, data: Record<string, unknown>) =>
    db.saleEvent.create({ data: { organizationId: orgId, catalogId, customerId, kind: EVENT_KIND, data: asJson({ ...base, ...data }) } });

  const noted = (_: unknown) => ({ openedBuyer: false });
  if (sale.source && sale.source !== "AUCTION") return noted(await note(null, null, { summary: "קנייה מהחנות: לא נקלטת" }));
  const link = sale.auction ? await db.externalSale.findFirst({ where: { organizationId: orgId, connectionId, environment, externalId: String(sale.auction.id), unlinkedAt: null } }) : null;
  if (!link) return noted(await note(null, null, { summary: `המכירה ${sale.auction ? String(sale.auction.id) : "?"} אינה מקושרת לקטלוג כאן` }));

  if (sale.status === "CANCELLED" || sale.status === "REFUNDED") {
    // the purchases stay (the lot is still sold until a person says otherwise); the money this import wrote for the bill is not there any more
    const word = sale.status === "CANCELLED" ? "בוטל" : "הוחזר";
    const recorded = await db.purchase.findMany({ where: { organizationId: orgId, externalTransactionId: { startsWith: `bidspirit:${sale.saleId}:` } }, select: { id: true, lotId: true, status: true } });
    const lots = recorded.map((p) => ({ purchaseId: p.id, lotId: p.lotId, purchaseStatus: p.status }));
    const voided = await voidBillPayments(orgId, link.catalogId, sale, `החשבון ${sale.billNumber ?? sale.saleId} ${word} בביטספיריט`);
    const kept = await db.payment.count({ where: { organizationId: orgId, status: "RECORDED", externalId: { startsWith: `bidspirit:${sale.saleId}:` } } });
    // a lot that another live bill already carries (the bill was replaced) needs nothing; a lot with no live bill left waits for a person
    const covered = await lotsOfLiveBills(orgId, link.catalogId, recorded.flatMap((p) => (p.lotId ? [p.lotId] : [])), sale.saleId);
    const alone = recorded.filter((p) => p.status === "ACTIVE" && p.lotId && !covered.has(p.lotId));
    const needsAttention = alone.length > 0 || kept > 0;
    const parts = [`החשבון ${word} בביטספיריט.`];
    if (voided.length) parts.push(`התשלום שנרשם (${voided.map((v) => v.amount).join(", ")}) בוטל אוטומטית.`);
    if (kept) parts.push("נשאר תשלום שנרשם ידנית.");
    if (!recorded.length) parts.push("לא נרשמה ממנו שום רכישה.");
    else if (alone.length) parts.push("הרכישות נשארו ללא חשבון פעיל, ולא שונו.");
    else parts.push("הלוטים כבר בחשבון אחר.");
    if (needsAttention) parts.push("יש לטפל ידנית");
    return noted(await note(link.catalogId, null, { summary: parts.join(" "), needsAttention, lots, ...(voided.length ? { voidedPayments: voided } : {}), ...(kept ? { paymentKept: true } : {}) }));
  }
  const buyerId = buyerIdOf(sale.buyerRef);
  if (!buyerId) return noted(await note(link.catalogId, null, { summary: "בחשבון אין מזהה קונה: לא נקלט", needsAttention: true }));
  if (!sale.items.length) return noted(await note(link.catalogId, null, { summary: "בחשבון אין לוטים: לא נקלט", needsAttention: true }));

  const principal = systemPrincipal(orgId);
  const out = await db.$transaction(
    async (tx) => {
      const m = await matchCustomer(tx, orgId, { system: "bidspirit", buyerId });
      let customerId: string;
      let created = false;
      if (m.kind === "EXISTING") customerId = m.customerId;
      else if (m.kind === "NONE") {
        const c = await createCustomerTx(tx, principal, { name: `קונה ביטספיריט ${buyerId}`, needsDetails: true }, { system: "bidspirit", buyerId });
        await tx.saleEvent.create({ data: { organizationId: orgId, customerId: c.id, catalogId: link.catalogId, kind: "CUSTOMER_CREATED", data: asJson({ source: "bidspirit-webhook", bidspiritId: buyerId }) } });
        customerId = c.id;
        created = true;
      } else {
        return { customerId: null as string | null, created: false, results: [] as LotResult[], ambiguous: true, payment: null as { amount: string; created: boolean; corrected?: boolean; breakdown?: PaymentBreakdown } | null, filled: 0, shippingUsd: 0 };
      }
      await attachIdentities(tx, orgId, customerId, { system: "bidspirit", buyerId });

      const results: LotResult[] = [];
      // the commission and tax of the bill, split over its lots by hammer price (null: hammer only)
      const money = billMoney(sale);
      const weights = sale.items.map((i) => i.price ?? 0);
      const premiumShare = money ? splitByWeight(money.premiumUsd, weights) : null;
      const taxShare = money ? splitByWeight(money.taxUsd, weights) : null;
      let filled = 0;
      for (const [idx, it] of sale.items.entries()) {
        const itemId = String(it.itemId);
        const lotNumber = it.lotNumber === null || it.lotNumber === undefined ? null : String(it.lotNumber);
        // the lot this catalog sent: by the id Bidspirit gave it, else by the number it carries there (only when that is unambiguous)
        let ext = await tx.externalLot.findFirst({ where: { saleId: link.id, externalId: itemId } });
        if (!ext && lotNumber) {
          const same = await tx.externalLot.findMany({ where: { saleId: link.id, externalIndex: lotNumber } });
          if (same.length === 1) ext = same[0]!;
        }
        if (!ext) {
          results.push({ itemId, lotNumber, outcome: "NO_LOT", message: "הלוט אינו אחד מאלה ששלחנו לביטספיריט" });
          continue;
        }
        if (it.price === null || it.price === undefined) {
          results.push({ itemId, lotNumber, outcome: "NO_PRICE", lotId: ext.lotId, message: "בחשבון אין מחיר ללוט" });
          continue;
        }
        const price = it.price.toFixed(2);
        const txnId = `bidspirit:${sale.saleId}:${itemId}`;
        const active = await tx.purchase.findFirst({ where: { organizationId: orgId, lotId: ext.lotId, status: "ACTIVE" } });
        if (active) {
          const same = active.customerId === customerId && active.hammerPrice?.toFixed(2) === price;
          // a purchase recorded before the bill's commission and tax were read gets them now - never over what is known
          if (same && premiumShare && taxShare && active.buyerPremium === null && active.tax === null) {
            await tx.purchase.update({ where: { id: active.id }, data: { buyerPremium: premiumShare[idx]!.toFixed(2), tax: taxShare[idx]!.toFixed(2) } });
            filled += 1;
          }
          results.push({ itemId, lotNumber, lotId: ext.lotId, purchaseId: active.id, price, outcome: same ? "UNCHANGED" : "CONFLICT", ...(same ? {} : { message: "כבר רשומה רכישה אחרת (קונה או מחיר שונים). לא שונתה" }) });
          continue;
        }
        if (await tx.purchase.findFirst({ where: { organizationId: orgId, externalTransactionId: txnId }, select: { id: true } })) {
          results.push({ itemId, lotNumber, lotId: ext.lotId, price, outcome: "CONFLICT", message: "רכישה של החשבון הזה בוטלה קודם. לא נרשמה מחדש" });
          continue;
        }
        try {
          const p = await recordSaleTx(tx, principal, { lotId: ext.lotId, customerId, hammerPrice: price, buyerPremium: premiumShare ? premiumShare[idx]!.toFixed(2) : null, tax: taxShare ? taxShare[idx]!.toFixed(2) : null, source: "IMPORT", externalTransactionId: txnId, orderExternalId: sale.billNumber === null || sale.billNumber === undefined ? null : String(sale.billNumber) });
          results.push({ itemId, lotNumber, lotId: ext.lotId, purchaseId: p.id, price, outcome: "SOLD" });
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          results.push({ itemId, lotNumber, lotId: ext.lotId, price, outcome: "CONFLICT", message: e.message });
        }
      }
      const payment = sale.status === "PAID" ? await recordBillPaid(tx, orgId, sale, results, customerId, link.catalogId, money) : null;
      return { customerId, created, results, ambiguous: false, payment, filled, shippingUsd: money?.shippingUsd ?? 0 };
    },
    { timeout: 30_000, maxWait: 10_000 },
  );

  // a direct purchase has no bill to replace: nothing is dropped and no earlier bill is settled by it
  const returned = out.ambiguous || !out.customerId || opts.direct ? [] : await dropLotsLeftOutOfNewBill(orgId, link.catalogId, out.customerId, sale.saleId, out.results.map((r) => r.lotId).filter((x): x is string => !!x));
  if (out.ambiguous) return noted(await note(link.catalogId, null, { summary: "לא ברור מי הלקוח (כמה לקוחות עם אותו מזהה). לא נקלט", needsAttention: true }));
  const count = (o: Outcome) => out.results.filter((r) => r.outcome === o).length;
  const needsAttention = out.results.some((r) => r.outcome === "CONFLICT" || r.outcome === "NO_LOT" || r.outcome === "NO_PRICE");
  // a bill that went back to unpaid after being paid: the payment already written stays until a person decides
  const reverted = previousStatus === "PAID" && sale.status === "PENDING_PAYMENT";
  await note(link.catalogId, out.customerId, {
    summary: `${opts.direct ? "קנייה ישירה (עוד אין חשבון, העמלה והמס יתמלאו כשיגיע): " : ""}${count("SOLD")} נרשמו כנמכרו${count("UNCHANGED") ? `, ${count("UNCHANGED")} כבר היו רשומים` : ""}${needsAttention ? `, ${out.results.length - count("SOLD") - count("UNCHANGED")} דורשים טיפול` : ""}${out.created ? " · נפתח לקוח חדש" : ""}${out.filled ? ` · עודכנו עמלה ומס ב-${out.filled} לוטים` : ""}${out.payment?.created ? ` · נרשם תשלום (${out.payment.amount}${paymentParts(out.payment.breakdown)})` : ""}${out.payment?.corrected ? ` · התשלום עודכן ל-${out.payment.amount}${paymentParts(out.payment.breakdown)}` : ""}${!out.payment && out.shippingUsd > 0 ? ` · בחשבון משלוח של ${out.shippingUsd.toFixed(2)} (יירשם בתשלום)` : ""}${returned.filter((r) => r.cancelled).length ? ` · בוטלה הרכישה של ${returned.filter((r) => r.cancelled).map((r) => `לוט ${r.lotNumber ?? "?"}`).join(", ")} (הוחזר ללא נמכר, החשבון הקודם בוטל והחדש בלעדיו)` : ""}${returned.filter((r) => !r.cancelled).length ? ` · לא ניתן היה לבטל את הרכישה של ${returned.filter((r) => !r.cancelled).map((r) => `לוט ${r.lotNumber ?? "?"}`).join(", ")}: יש לטפל ידנית` : ""}${reverted ? " · החשבון חזר למצב ממתין לתשלום. התשלום שנרשם לא בוטל - יש לטפל ידנית" : ""}`,
    needsAttention: needsAttention || reverted || returned.some((r) => !r.cancelled),
    ...(returned.length ? { returned } : {}),
    payment: out.payment?.created ? { amount: out.payment.amount, breakdown: out.payment.breakdown } : undefined,
    ...(out.shippingUsd > 0 ? { shipping: out.shippingUsd.toFixed(2) } : {}),
    ...(opts.direct ? { direct: true } : {}),
    newCustomer: out.created,
    lots: out.results,
  });
  if (!opts.direct) await settleReplacedBills(orgId, link.catalogId, sale.saleId, out.results.flatMap((r) => (r.lotId && (r.outcome === "SOLD" || r.outcome === "UNCHANGED") ? [r.lotId] : [])));
  return { openedBuyer: out.created };
}

/** The payments this import wrote for a bill that is cancelled or refunded: voided (what a person wrote by hand is left). */
async function voidBillPayments(orgId: string, catalogId: string, sale: z.infer<typeof saleSchema>, reason: string): Promise<{ paymentId: string; amount: string }[]> {
  const pays = await db.payment.findMany({ where: { organizationId: orgId, status: "RECORDED", source: "IMPORT", externalId: { startsWith: `bidspirit:${sale.saleId}:` } }, include: { order: { select: { customerId: true } } } });
  const out: { paymentId: string; amount: string }[] = [];
  for (const p of pays) {
    const done = await db.$transaction(async (tx) => {
      const r = await tx.payment.updateMany({ where: { id: p.id, status: "RECORDED" }, data: { status: "VOIDED", voidedAt: new Date(), voidReason: reason } });
      if (!r.count) return false;
      await tx.saleEvent.create({ data: { organizationId: orgId, customerId: p.order.customerId, catalogId, kind: "PAYMENT_VOIDED", data: asJson({ paymentId: p.id, amount: p.amount.toFixed(2), reason, source: "bidspirit-webhook", saleId: sale.saleId }) } });
      return true;
    });
    if (done) out.push({ paymentId: p.id, amount: p.amount.toFixed(2) });
  }
  return out;
}

/**
 * Of these lots, the ones that another bill (not `exceptSaleId`) still carries: its latest notice is not a cancel / refund and
 * it listed the lot as sold. A cancelled bill that was replaced leaves nothing for a person to do.
 */
async function lotsOfLiveBills(orgId: string, catalogId: string, lotIds: string[], exceptSaleId: string): Promise<Set<string>> {
  const covered = new Set<string>();
  const liveCache = new Map<string, boolean>();
  const isLive = async (saleId: string) => {
    if (!liveCache.has(saleId)) {
      const last = await db.saleEvent.findFirst({ where: { organizationId: orgId, kind: EVENT_KIND, data: { path: ["saleId"], equals: saleId } }, orderBy: { createdAt: "desc" }, select: { data: true } });
      const st = (last?.data as { status?: string } | null)?.status;
      liveCache.set(saleId, st !== "CANCELLED" && st !== "REFUNDED");
    }
    return liveCache.get(saleId)!;
  };
  for (const lotId of lotIds) {
    const events = await db.saleEvent.findMany({ where: { organizationId: orgId, catalogId, kind: EVENT_KIND, data: { path: ["lots"], array_contains: [{ lotId }] } }, select: { data: true } });
    for (const e of events) {
      const d = e.data as { saleId?: string; lots?: { lotId?: string; outcome?: string }[] };
      if (!d.saleId || d.saleId === exceptSaleId) continue;
      if (!d.lots?.some((l) => l.lotId === lotId && (l.outcome === "SOLD" || l.outcome === "UNCHANGED"))) continue;
      if (await isLive(d.saleId)) {
        covered.add(lotId);
        break;
      }
    }
  }
  return covered;
}

/**
 * A bill was applied: an earlier cancelled / refunded bill that was waiting for a person only because its lots had no live
 * bill is settled when every lot of it is in a live bill now (this one, usually: the replacement). Written on that notice.
 */
async function settleReplacedBills(orgId: string, catalogId: string, newSaleId: string, lotIds: string[]) {
  if (!lotIds.length) return;
  try {
    const waiting = await db.saleEvent.findMany({ where: { organizationId: orgId, catalogId, kind: EVENT_KIND, createdAt: { gte: new Date(Date.now() - 90 * 86_400_000) }, data: { path: ["needsAttention"], equals: true } }, select: { id: true, data: true } });
    for (const e of waiting) {
      const d = e.data as { saleId?: string; status?: string; summary?: string; paymentKept?: boolean; lots?: { lotId?: string | null; purchaseStatus?: string }[] };
      if ((d.status !== "CANCELLED" && d.status !== "REFUNDED") || !d.saleId || d.saleId === newSaleId || d.paymentKept || !d.lots?.length) continue;
      const mine = d.lots.flatMap((l) => (l.lotId && l.purchaseStatus === "ACTIVE" ? [l.lotId] : []));
      if (!mine.length || !mine.some((id) => lotIds.includes(id))) continue;
      const covered = await lotsOfLiveBills(orgId, catalogId, mine, d.saleId);
      if (mine.some((id) => !covered.has(id))) continue;
      await db.saleEvent.update({ where: { id: e.id }, data: { data: asJson({ ...d, needsAttention: false, resolvedBy: newSaleId, resolvedAt: new Date().toISOString(), summary: `${(d.summary ?? "").replace(/ ?יש לטפל ידנית$/, "").replace("הרכישות נשארו ללא חשבון פעיל, ולא שונו.", "").trim()} הוחלף בחשבון ${newSaleId}: אין מה לטפל.` }) } });
    }
  } catch (err) {
    log.error("bidspirit webhook: replaced bills not settled", { err });
  }
}

/**
 * A bill was cancelled in Bidspirit and a new one opened for the same buyer with only some of its lots: that lot went back
 * to unsold there. Its purchase here is cancelled, and only then - the cancelled bill alone never undoes anything.
 * Not touched: a lot that is in the new bill, a bill that had a payment recorded, a book already shipped (those are
 * reported for a person to handle).
 */
async function dropLotsLeftOutOfNewBill(orgId: string, catalogId: string, customerId: string, newSaleId: string, keptLotIds: string[]) {
  const out: { purchaseId: string; lotNumber: string | null; saleId: string; cancelled: boolean; message?: string }[] = [];
  const candidates = await db.purchase.findMany({
    where: { organizationId: orgId, catalogId, customerId, status: "ACTIVE", lotId: { notIn: keptLotIds }, externalTransactionId: { startsWith: "bidspirit:", not: { startsWith: `bidspirit:${newSaleId}:` } } },
    select: { id: true, lotId: true, customerId: true, catalogId: true, hammerPrice: true, externalTransactionId: true, lot: { select: { lotNumber: true } } },
  });
  const cancelledBills = new Map<string, boolean>();
  const principal = systemPrincipal(orgId);
  for (const c of candidates) {
    const oldSale = c.externalTransactionId!.split(":")[1];
    if (!oldSale || !c.lotId) continue;
    if (!cancelledBills.has(oldSale)) {
      const last = await db.saleEvent.findFirst({ where: { organizationId: orgId, kind: EVENT_KIND, data: { path: ["saleId"], equals: oldSale } }, orderBy: { createdAt: "desc" }, select: { data: true } });
      const st = (last?.data as { status?: string } | null)?.status;
      // only a bill that was replaced: the new one carries at least one lot of the cancelled one (a later, unrelated bill of the same buyer is not a replacement)
      const shared = (st === "CANCELLED" || st === "REFUNDED") && (await db.purchase.count({ where: { organizationId: orgId, externalTransactionId: { startsWith: `bidspirit:${oldSale}:` }, lotId: { in: keptLotIds } } })) > 0;
      cancelledBills.set(oldSale, shared);
    }
    if (!cancelledBills.get(oldSale)) continue;
    const lotNumber = c.lot?.lotNumber === undefined || c.lot?.lotNumber === null ? null : String(c.lot.lotNumber);
    // any payment this import wrote for the old bill, voided by its cancellation or not: the lot is then a person's decision
    const paid = await db.payment.count({ where: { organizationId: orgId, source: "IMPORT", externalId: { startsWith: `bidspirit:${oldSale}:` } } });
    if (paid) {
      out.push({ purchaseId: c.id, lotNumber, saleId: oldSale, cancelled: false, message: "נרשם תשלום על החשבון שבוטל" });
      continue;
    }
    try {
      await db.$transaction((tx) => cancelPurchaseTx(tx, principal, { id: c.id, lotId: c.lotId!, customerId: c.customerId, catalogId: c.catalogId, hammerPrice: c.hammerPrice }, { reason: `הלוט הוחזר ללא נמכר בביטספיריט: החשבון ${oldSale} בוטל והחשבון ${newSaleId} נפתח בלעדיו`, lotStatus: "ASSIGNED" }));
      out.push({ purchaseId: c.id, lotNumber, saleId: oldSale, cancelled: true });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      out.push({ purchaseId: c.id, lotNumber, saleId: oldSale, cancelled: false, message: e.message });
    }
  }
  return out;
}

export interface DirectItem {
  itemId: string;
  lotNumber: string | null;
  price: number;
}

/**
 * The lots an "items updated" notice says were SOLD just now: an item that carries the sold price and the winning bid.
 * (An update of an unsold item carries neither.) Each item once, whatever the number of languages it comes in.
 */
export function soldItemsOfUpdate(body: unknown): DirectItem[] {
  const out = new Map<string, DirectItem>();
  const langs = (body as { itemsByLanguage?: Record<string, unknown> } | null)?.itemsByLanguage;
  if (!langs || typeof langs !== "object") return [];
  for (const list of Object.values(langs)) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const e = entry as { soldBid?: { price?: unknown } | null; item?: { id?: unknown; itemIndex?: unknown; soldPrice?: unknown } } | null;
      const item = e?.item;
      const price = typeof item?.soldPrice === "number" ? item.soldPrice : null;
      if (!e?.soldBid || !item || item.id === undefined || item.id === null || price === null || price <= 0) continue;
      const id = String(item.id);
      if (!out.has(id)) out.set(id, { itemId: id, lotNumber: item.itemIndex === undefined || item.itemIndex === null ? null : String(item.itemIndex), price });
    }
  }
  return [...out.values()];
}

export interface DirectPurchaseInput extends DirectItem {
  /** the Bidspirit user id of the buyer, as the catalog gives it */
  buyerId: string;
}

/**
 * Records what Bidspirit says was bought directly (a lot sold after the sale, no bill yet): each lot not yet recorded as sold
 * becomes sold to its buyer at the sold price, as if its bill had arrived without commission and tax (those stay empty - never
 * invented - and are filled when the bill's own notice comes). Nothing is written to Bidspirit. A lot already sold here is left as it is.
 */
export async function recordDirectPurchases(connection: NonNullable<Awaited<ReturnType<typeof connectionOfHouse>>>, auctionId: string, items: DirectPurchaseInput[]): Promise<{ recorded: string[]; openedBuyer: boolean }> {
  const link = await db.externalSale.findFirst({ where: { organizationId: connection.organizationId, connectionId: connection.id, environment: environmentOf(connection), externalId: auctionId, unlinkedAt: null } });
  if (!link || !items.length) return { recorded: [], openedBuyer: false };
  const ext = await db.externalLot.findMany({ where: { saleId: link.id, externalId: { in: items.map((i) => i.itemId) } }, select: { externalId: true, lotId: true } });
  const lotOf = new Map(ext.flatMap((e) => (e.externalId ? [[e.externalId, e.lotId] as [string, string]] : [])));
  const taken = new Set((await db.purchase.findMany({ where: { lotId: { in: [...lotOf.values()] }, status: "ACTIVE" }, select: { lotId: true } })).map((p) => p.lotId));
  const recorded: string[] = [];
  let openedBuyer = false;
  for (const it of items) {
    const lotId = lotOf.get(it.itemId);
    if (lotId && taken.has(lotId)) continue; // already sold here (its bill came first)
    const sale: z.infer<typeof saleSchema> = { saleId: `direct-${it.itemId}`, source: "AUCTION", status: "PENDING_PAYMENT", buyerRef: `u-${it.buyerId}`, auction: { id: auctionId }, items: [{ itemId: it.itemId, lotNumber: it.lotNumber, price: it.price }] };
    const r = await applySale(connection.organizationId, environmentOf(connection), connection.id, null, "DIRECT_PURCHASE", sale, null, { direct: true });
    if (r.openedBuyer) openedBuyer = true;
    recorded.push(it.itemId);
  }
  return { recorded, openedBuyer };
}

/** the last deliveries that concerned a sale of this house, newest first */
export async function recentDeliveries(organizationId: string, limit = 30) {
  const rows = await db.saleEvent.findMany({ where: { organizationId, kind: EVENT_KIND }, orderBy: { createdAt: "desc" }, take: limit });
  return rows.map((r) => ({ id: r.id, at: r.createdAt.toISOString(), catalogId: r.catalogId, customerId: r.customerId, data: r.data as Record<string, unknown> }));
}

/**
 * Goes over the kept copies (valid signature, sale notices) of this house since a time and settles each bill by the latest
 * notice of it, exactly as a delivery would - for notices that were turned away or only logged before a fix. Nothing is
 * undone: what is already recorded stays (an identical record is "unchanged"). With apply false it only counts the bills.
 */
export async function replayKeptDeliveries(houseId: string, opts: { since: Date; apply: boolean; /** only these bills ("bill-432") */ onlySaleIds?: string[] }): Promise<{ bills: number; applied: number; openedBuyers: number }> {
  const connection = await connectionOfHouse(houseId);
  if (!connection) throw new AppError("NOT_FOUND", "אין חיבור לבית המכירות");
  const rows = await db.saleEvent.findMany({ where: { organizationId: connection.organizationId, kind: RAW_KIND, createdAt: { gte: opts.since }, data: { path: ["signatureValid"], equals: true } }, orderBy: { createdAt: "asc" } });
  const latest = new Map<string, { sale: z.infer<typeof saleSchema>; event: string; previousStatus: string | null; deliveryId: string | null }>();
  for (const r of rows) {
    const d = r.data as { body?: string; deliveryId?: string | null; truncated?: boolean };
    if (!d.body || d.truncated) continue;
    try {
      const parsed = bodySchema.parse(JSON.parse(d.body));
      if ((parsed.notificationType !== "SALE_CREATED" && parsed.notificationType !== "SALE_STATUS_CHANGED") || !parsed.sale) continue;
      if (opts.onlySaleIds && !opts.onlySaleIds.includes(parsed.sale.saleId)) continue;
      latest.set(parsed.sale.saleId, { sale: parsed.sale, event: parsed.notificationType, previousStatus: parsed.previousStatus ?? null, deliveryId: d.deliveryId ?? null });
    } catch {
      /* an unreadable copy stays as it is */
    }
  }
  let applied = 0;
  let openedBuyers = 0;
  if (opts.apply) {
    for (const v of latest.values()) {
      const out = await applySale(connection.organizationId, environmentOf(connection), connection.id, v.deliveryId, v.event, v.sale, v.previousStatus);
      applied++;
      if (out.openedBuyer) openedBuyers++;
    }
    if (openedBuyers) requestCustomerPull(connection.organizationId, houseId);
  }
  return { bills: latest.size, applied, openedBuyers };
}
