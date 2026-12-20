import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "../db";
import { asJson } from "../json";
import { log } from "../log";
import { AppError } from "../errors";
import type { DevicePrincipal } from "../auth/principal";
import { attachIdentities, createCustomerTx, matchCustomer } from "../services/customers";
import { recordSaleTx } from "../services/sales";
import { connectionOfHouse, environmentOf, webhookSecretOf } from "./connection";
import { AVOT_CURRENCY } from "./mapper";
import { EVENT_KIND } from "./events";
import { requestCustomerPull } from "./customer-sync";

/*
 * Bidspirit tells us about a sale the moment a bill is issued or changes. Nothing here asks Bidspirit anything: the
 * delivery carries the sale (which lots, at what price, to which buyer), and only what is certain is written:
 *   - a lot that this catalog sent to Bidspirit (its Bidspirit id is known) becomes SOLD with the price;
 *   - the buyer is the customer with that Bidspirit user id ("u-1234" -> 1234), opened (marked "needs details") when
 *     the person is not in the customer list yet - a later one-time pull of the users fills in the rest;
 *   - nothing is ever undone or overwritten by a delivery: a cancelled or refunded bill, or a different buyer or price
 *     than what is recorded, is written to the log for a person to decide.
 * Every delivery that concerns a sale leaves one entry in the sale log (kind BIDSPIRIT_SALE), so what arrived and what
 * was done with it can be seen afterwards. Deliveries about anything else are acknowledged and not stored (our own
 * writes to the sale make Bidspirit send "lots updated" all the time).
 */

export { EVENT_KIND };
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

export async function receiveWebhook(houseId: string, headers: Headers, rawBody: string): Promise<WebhookReply> {
  if (!/^[0-9a-f-]{36}$/i.test(houseId)) return { status: 404, body: { success: false } };
  const connection = await connectionOfHouse(houseId);
  const secret = connection ? webhookSecretOf(connection) : null;
  if (!connection || !secret) return { status: 404, body: { success: false } };
  if (!verifySignature(secret, headers.get("x-bidspirit-signature-256"), rawBody)) return { status: 401, body: { success: false } };

  let parsed: z.infer<typeof bodySchema>;
  try {
    parsed = bodySchema.parse(JSON.parse(rawBody));
  } catch {
    return { status: 400, body: { success: false } };
  }
  const type = parsed.notificationType;
  const deliveryId = headers.get("x-bidspirit-delivery");
  if (type === "TEST") {
    await db.saleEvent.create({ data: { organizationId: connection.organizationId, kind: EVENT_KIND, data: asJson({ deliveryId, event: "TEST", summary: "אירוע בדיקה התקבל והחתימה אומתה" }) } });
    return { status: 200, body: { success: true } };
  }
  if ((type !== "SALE_CREATED" && type !== "SALE_STATUS_CHANGED") || !parsed.sale) return { status: 200, body: { success: true } };

  // the same delivery arrives again after a failed answer: it is settled once
  if (deliveryId) {
    const done = await db.saleEvent.findFirst({ where: { organizationId: connection.organizationId, kind: EVENT_KIND, data: { path: ["deliveryId"], equals: deliveryId } }, select: { id: true } });
    if (done) return { status: 200, body: { success: true } };
  }

  try {
    const { openedBuyer } = await applySale(connection.organizationId, environmentOf(connection), connection.id, deliveryId, type, parsed.sale, parsed.previousStatus ?? null);
    // a buyer we did not know was opened with a placeholder name: one look at the newest users fills the person in
    if (openedBuyer) requestCustomerPull(connection.organizationId, houseId);
  } catch (err) {
    // not answered with success: Bidspirit sends it again (after 1, 5, 30 minutes, 2 and 12 hours)
    log.error("bidspirit webhook failed", { err, deliveryId, type });
    return { status: 500, body: { success: false } };
  }
  return { status: 200, body: { success: true } };
}

async function applySale(orgId: string, environment: string, connectionId: string, deliveryId: string | null, event: string, sale: z.infer<typeof saleSchema>, previousStatus: string | null): Promise<{ openedBuyer: boolean }> {
  const base = { deliveryId, event, saleId: sale.saleId, status: sale.status, previousStatus, billNumber: sale.billNumber ?? null, buyerRef: sale.buyerRef ?? null };
  const note = (catalogId: string | null, customerId: string | null, data: Record<string, unknown>) =>
    db.saleEvent.create({ data: { organizationId: orgId, catalogId, customerId, kind: EVENT_KIND, data: asJson({ ...base, ...data }) } });

  const noted = (_: unknown) => ({ openedBuyer: false });
  if (sale.source && sale.source !== "AUCTION") return noted(await note(null, null, { summary: "קנייה מהחנות: לא נקלטת" }));
  const link = sale.auction ? await db.externalSale.findFirst({ where: { organizationId: orgId, connectionId, environment, externalId: String(sale.auction.id), unlinkedAt: null } }) : null;
  if (!link) return noted(await note(null, null, { summary: `המכירה ${sale.auction ? String(sale.auction.id) : "?"} אינה מקושרת לקטלוג כאן` }));

  if (sale.status === "CANCELLED" || sale.status === "REFUNDED") {
    // never undone by itself: the lots keep what was recorded until a person decides
    const recorded = await db.purchase.findMany({ where: { organizationId: orgId, externalTransactionId: { startsWith: `bidspirit:${sale.saleId}:` } }, select: { id: true, lotId: true, status: true } });
    const lots = recorded.map((p) => ({ purchaseId: p.id, lotId: p.lotId, purchaseStatus: p.status }));
    return noted(await note(link.catalogId, null, { summary: sale.status === "CANCELLED" ? "החשבון בוטל בביטספיריט. הרכישות שנרשמו לא שונו - יש לטפל ידנית" : "החשבון הוחזר בביטספיריט. הרכישות שנרשמו לא שונו - יש לטפל ידנית", needsAttention: true, lots }));
  }
  if (sale.currency && sale.currency !== AVOT_CURRENCY) return noted(await note(link.catalogId, null, { summary: `מטבע לא צפוי (${sale.currency}): לא נקלט`, needsAttention: true }));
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
        return { customerId: null as string | null, created: false, results: [] as LotResult[], ambiguous: true };
      }
      await attachIdentities(tx, orgId, customerId, { system: "bidspirit", buyerId });

      const results: LotResult[] = [];
      for (const it of sale.items) {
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
          results.push({ itemId, lotNumber, lotId: ext.lotId, purchaseId: active.id, price, outcome: same ? "UNCHANGED" : "CONFLICT", ...(same ? {} : { message: "כבר רשומה רכישה אחרת (קונה או מחיר שונים). לא שונתה" }) });
          continue;
        }
        if (await tx.purchase.findFirst({ where: { organizationId: orgId, externalTransactionId: txnId }, select: { id: true } })) {
          results.push({ itemId, lotNumber, lotId: ext.lotId, price, outcome: "CONFLICT", message: "רכישה של החשבון הזה בוטלה קודם. לא נרשמה מחדש" });
          continue;
        }
        try {
          const p = await recordSaleTx(tx, principal, { lotId: ext.lotId, customerId, hammerPrice: price, source: "IMPORT", externalTransactionId: txnId, orderExternalId: sale.billNumber === null || sale.billNumber === undefined ? null : String(sale.billNumber) });
          results.push({ itemId, lotNumber, lotId: ext.lotId, purchaseId: p.id, price, outcome: "SOLD" });
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          results.push({ itemId, lotNumber, lotId: ext.lotId, price, outcome: "CONFLICT", message: e.message });
        }
      }
      return { customerId, created, results, ambiguous: false };
    },
    { timeout: 30_000, maxWait: 10_000 },
  );

  if (out.ambiguous) return noted(await note(link.catalogId, null, { summary: "לא ברור מי הלקוח (כמה לקוחות עם אותו מזהה). לא נקלט", needsAttention: true }));
  const count = (o: Outcome) => out.results.filter((r) => r.outcome === o).length;
  const needsAttention = out.results.some((r) => r.outcome === "CONFLICT" || r.outcome === "NO_LOT" || r.outcome === "NO_PRICE");
  await note(link.catalogId, out.customerId, {
    summary: `${count("SOLD")} נרשמו כנמכרו${count("UNCHANGED") ? `, ${count("UNCHANGED")} כבר היו רשומים` : ""}${needsAttention ? `, ${out.results.length - count("SOLD") - count("UNCHANGED")} דורשים טיפול` : ""}${out.created ? " · נפתח לקוח חדש" : ""}`,
    needsAttention,
    newCustomer: out.created,
    lots: out.results,
  });
  return { openedBuyer: out.created };
}

/** the last deliveries that concerned a sale of this house, newest first */
export async function recentDeliveries(organizationId: string, limit = 30) {
  const rows = await db.saleEvent.findMany({ where: { organizationId, kind: EVENT_KIND }, orderBy: { createdAt: "desc" }, take: limit });
  return rows.map((r) => ({ id: r.id, at: r.createdAt.toISOString(), catalogId: r.catalogId, customerId: r.customerId, data: r.data as Record<string, unknown> }));
}
