import "server-only";
import { db } from "../db";
import { asJson } from "../json";
import { log } from "../log";
import { connectionOfHouse, environmentOf, platformFor } from "./connection";
import { INTERNAL } from "./client";
import { PlatformError } from "./platform";
import { EVENT_KIND } from "./events";

/*
 * After a sale day: which lots did Bidspirit sell that we have not recorded as sold, and why?
 * A lot is sold in Bidspirit the moment it is won, but the notice that records it here only comes when the buyer's bill
 * is ISSUED: a bill left as a draft (or never made) sends nothing. One read of the sale's catalog says which lots are
 * sold and to which user; for the buyers of the lots we have not recorded, one read of their bills says what state the
 * bill is in. Nothing is written to Bidspirit and no lot or sale is changed here - the answer is only put in the log
 * (flagged for attention when something is missing) so a person can issue the bills. A bill that gets issued later
 * sends its notice by itself and is recorded as any other.
 *
 * Like the other background looks, it never knocks without a live connection (nothing runs, nothing is logged) and it
 * never signs in by itself.
 */

export interface UnrecordedBuyer {
  buyerId: string;
  lots: { lotNumber: string; itemId: string; price: number | null }[];
  total: number;
  /** the state Bidspirit gives the buyer's bill for this sale (DRAFT, ...), or null when there is no bill at all */
  billState: string | null;
  billId: string | null;
}
export interface SaleCheck {
  auctionId: string;
  catalogId: string;
  soldInBidspirit: number;
  recorded: number;
  unrecorded: UnrecordedBuyer[];
  summary: string;
}
export type BillsCheckResult = { ran: false; reason: string } | { ran: true; sales: SaleCheck[] };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;


/** the sold lots (as the catalog read gives them) whose lot is not recorded as sold here, grouped by buyer */
export function groupUnrecorded(sold: Record<string, unknown>[], lotOf: Map<string, string>, soldHere: Set<string>): Map<string, UnrecordedBuyer> {
  const byBuyer = new Map<string, UnrecordedBuyer>();
  for (const i of sold) {
    if (soldHere.has(lotOf.get(String(i.id)) ?? "")) continue;
    const buyerId = String(i.buyerId);
    const price = num(i.soldPrice);
    const b = byBuyer.get(buyerId) ?? { buyerId, lots: [], total: 0, billState: null, billId: null };
    b.lots.push({ lotNumber: String(i.itemIndex ?? "?"), itemId: String(i.id), price });
    b.total += price ?? 0;
    byBuyer.set(buyerId, b);
  }
  return byBuyer;
}

export function describeBuyer(b: UnrecordedBuyer): string {
  const lots = b.lots.map((l) => l.lotNumber).join(", ");
  const bill = b.billState === null ? "אין חשבון" : b.billState === "DRAFT" ? `חשבון ${b.billId ?? ""} בטיוטה - לא הונפק`.replace("  ", " ") : `חשבון ${b.billId ?? ""} במצב ${b.billState}`.replace("  ", " ");
  return `קונה ${b.buyerId}: ${b.lots.length === 1 ? "לוט" : "לוטים"} ${lots} (${usd(b.total)}) - ${bill}`;
}

/** reads, compares and logs. `auctionId` limits it to one sale (the one whose day just ended). */
export async function checkUnrecordedWinners(organizationId: string, houseId: string, opts: { auctionId?: string; write?: boolean } = {}): Promise<BillsCheckResult> {
  const conn = await connectionOfHouse(houseId);
  if (!conn || conn.organizationId !== organizationId) return { ran: false, reason: "אין חיבור לביטספיריט" };
  if (conn.mode === "MOCK") return { ran: false, reason: "החיבור הוא חיבור דמו" };
  if (conn.status !== "OK") return { ran: false, reason: "החיבור לביטספיריט אינו פעיל. יש להתחבר עם קוד ולנסות שוב" };
  const links = await db.externalSale.findMany({ where: { organizationId, connectionId: conn.id, environment: environmentOf(conn), unlinkedAt: null, ...(opts.auctionId ? { externalId: opts.auctionId } : {}) } });
  if (!links.length) return { ran: false, reason: "אין מכירה מקושרת" };
  const { client } = platformFor(conn, { writes: false, autoLogin: false });
  const sales: SaleCheck[] = [];
  try {
    for (const link of links) {
      const r = await client.internal(INTERNAL.catalog, { auctionId: link.externalId });
      if (!isRecord(r) || !Array.isArray(r.items)) throw new PlatformError("contract", "מבנה הקטלוג של ביטספיריט לא מוכר", { operation: "getCatalog" });
      const sold = r.items.filter(isRecord).filter((i) => i.stateInContract === "SOLD" && !i.removedFromAuction && i.buyerId !== undefined && i.buyerId !== null);
      if (!sold.length) continue;
      const ext = await db.externalLot.findMany({ where: { saleId: link.id, externalId: { in: sold.map((i) => String(i.id)) } }, select: { externalId: true, lotId: true } });
      const lotOf = new Map(ext.flatMap((e) => (e.externalId ? [[e.externalId, e.lotId] as [string, string]] : [])));
      const lots = await db.lot.findMany({ where: { id: { in: [...lotOf.values()] } }, select: { id: true, commercialStatus: true } });
      const soldHere = new Set(lots.filter((l) => l.commercialStatus === "SOLD").map((l) => l.id));
      const byBuyer = groupUnrecorded(sold, lotOf, soldHere);
      const missing = [...byBuyer.values()].flatMap((b) => b.lots);
      for (const b of byBuyer.values()) {
        b.lots.sort((x, y) => Number(x.lotNumber) - Number(y.lotNumber));
        const bills = await client.internal(INTERNAL.userBills, { auctionId: link.externalId, userId: b.buyerId });
        const open = isRecord(bills) && isRecord(bills.openBill) ? bills.openBill : null;
        const past = isRecord(bills) && Array.isArray(bills.pastBills) ? bills.pastBills.filter(isRecord) : [];
        const bill = open ?? past[0] ?? null;
        b.billState = bill && typeof bill.billStatus === "string" ? bill.billStatus : bill ? "UNKNOWN" : null;
        b.billId = bill && bill.id !== undefined && bill.id !== null ? String(bill.id) : null;
      }
      const unrecorded = [...byBuyer.values()].sort((x, y) => Number(x.buyerId) - Number(y.buyerId));
      const summary = unrecorded.length
        ? `נמכרו בביטספיריט ${sold.length} לוטים, ${missing.length} מהם לא נרשמו כאן (אין התראת חשבון). ${unrecorded.map(describeBuyer).join(" · ")}`
        : `נמכרו בביטספיריט ${sold.length} לוטים וכולם רשומים כאן`;
      sales.push({ auctionId: link.externalId, catalogId: link.catalogId, soldInBidspirit: sold.length, recorded: sold.length - missing.length, unrecorded, summary });
    }
  } catch (err) {
    // no live connection after all: nothing to record
    if (err instanceof PlatformError && (err.kind === "auth" || err.kind === "mfa")) return { ran: false, reason: "החיבור לביטספיריט אינו פעיל. יש להתחבר עם קוד ולנסות שוב" };
    log.error("bidspirit bills check failed", { err });
    return { ran: false, reason: err instanceof PlatformError ? `הבדיקה נכשלה: ${err.message}` : "הבדיקה נכשלה בשגיאה לא צפויה" };
  }
  if (opts.write !== false) {
    for (const s of sales) {
      await db.saleEvent.create({ data: { organizationId, catalogId: s.catalogId, kind: EVENT_KIND, data: asJson({ event: "BILLS_CHECK", auctionId: s.auctionId, summary: s.summary, needsAttention: s.unrecorded.length > 0, unrecorded: s.unrecorded }) } });
    }
  }
  return { ran: true, sales };
}

/** after the day of a sale ended: look once soon, and once more later (bills are often issued some time after) */
const timers = new Map<string, ReturnType<typeof setTimeout>>();
export const BILLS_CHECK_DELAYS_MS = [10 * 60_000, 60 * 60_000];
export function requestBillsCheck(organizationId: string, houseId: string, auctionId: string): void {
  for (const delay of BILLS_CHECK_DELAYS_MS) {
    const key = `${organizationId}:${houseId}:${auctionId}:${delay}`;
    if (timers.has(key)) continue;
    const t = setTimeout(() => {
      timers.delete(key);
      void checkUnrecordedWinners(organizationId, houseId, { auctionId }).catch((err) => log.error("bidspirit bills check failed", { err }));
    }, delay);
    t.unref?.();
    timers.set(key, t);
  }
}
