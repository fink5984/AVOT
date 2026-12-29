import "server-only";
import { db } from "../db";
import { asJson } from "../json";
import { log } from "../log";
import { connectionOfHouse, environmentOf, platformFor } from "./connection";
import { INTERNAL } from "./client";
import { PlatformError } from "./platform";
import { EVENT_KIND } from "./events";
import { requestCustomerPull } from "./customer-sync";
import { recordDirectPurchases, type DirectItem, type DirectPurchaseInput } from "./webhook";

/*
 * A direct purchase (a lot bought after the sale, through the portal) is told to us by an "items updated" notice that has the
 * lot and the price but NOT the buyer. The buyer is in the sale's catalog, which one read gives. So: a short while after the
 * notice (the catalog may need a moment to show the buyer) the catalog is read, and each lot of the notice that is sold to a
 * known user and not yet recorded here is recorded as sold to that user - the same way a bill would have recorded it, with
 * the commission and tax left empty until the bill's own notice fills them. Looks are repeated a few times; a lot still
 * not recorded after the last one is put in the log for a person. Nothing is written to Bidspirit.
 *
 * The read uses the signed-in session a person made (it never signs in by itself): without one, the lot waits in the log.
 */

export const DIRECT_LOOK_DELAYS_MS = [15_000, 3 * 60_000, 20 * 60_000];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** the lots of a notice still being looked for, by "organization:house:auction:item" - a repeated notice does not start a second round of looks */
const waitingLots = new Map<string, DirectItem>();
const keyOf = (organizationId: string, houseId: string, auctionId: string, itemId: string) => `${organizationId}:${houseId}:${auctionId}:${itemId}`;

export interface DirectLook {
  /** the lots recorded in this look */
  recorded: string[];
  /** the lots still without a known buyer (or not readable) */
  waiting: string[];
  /** why nothing could be read, when it could not */
  reason?: string;
}

/** One look: reads the catalog and records the lots of `items` that are sold to a known user. Never throws. */
export async function lookForDirectSales(organizationId: string, houseId: string, auctionId: string, items: DirectItem[]): Promise<DirectLook> {
  const waiting = items.map((i) => i.itemId);
  const conn = await connectionOfHouse(houseId);
  if (!conn || conn.organizationId !== organizationId) return { recorded: [], waiting, reason: "אין חיבור לביטספיריט" };
  if (conn.mode === "MOCK") return { recorded: [], waiting, reason: "החיבור הוא חיבור דמו" };
  if (conn.status !== "OK") return { recorded: [], waiting, reason: "החיבור לביטספיריט אינו פעיל. יש להתחבר עם קוד" };
  try {
    const { client } = platformFor(conn, { writes: false, autoLogin: false });
    const r = await client.internal(INTERNAL.catalog, { auctionId });
    if (!isRecord(r) || !Array.isArray(r.items)) return { recorded: [], waiting, reason: "מבנה הקטלוג של ביטספיריט לא מוכר" };
    const byId = new Map(r.items.filter(isRecord).map((i) => [String(i.id), i] as const));
    const known: DirectPurchaseInput[] = [];
    for (const it of items) {
      const row = byId.get(it.itemId);
      if (!row || row.stateInContract !== "SOLD" || row.removedFromAuction || row.buyerId === undefined || row.buyerId === null || row.buyerId === "") continue;
      const price = typeof row.soldPrice === "number" && row.soldPrice > 0 ? row.soldPrice : it.price;
      known.push({ itemId: it.itemId, lotNumber: row.itemIndex === undefined || row.itemIndex === null ? it.lotNumber : String(row.itemIndex), price, buyerId: String(row.buyerId) });
    }
    if (!known.length) return { recorded: [], waiting, reason: "הקונה עוד לא מופיע בקטלוג" };
    const done = await recordDirectPurchases(conn, auctionId, known);
    if (done.openedBuyer) requestCustomerPull(organizationId, houseId);
    // lots already sold here (a bill came first) are not waiting either
    const settled = new Set(known.map((k) => k.itemId));
    return { recorded: done.recorded, waiting: waiting.filter((id) => !settled.has(id)) };
  } catch (err) {
    if (err instanceof PlatformError && (err.kind === "auth" || err.kind === "mfa")) return { recorded: [], waiting, reason: "החיבור לביטספיריט אינו פעיל. יש להתחבר עם קוד" };
    log.error("bidspirit direct purchase look failed", { err });
    return { recorded: [], waiting, reason: err instanceof PlatformError ? `הקריאה נכשלה: ${err.message}` : "הקריאה נכשלה בשגיאה לא צפויה" };
  }
}

/** what a person sees when a direct purchase could not be recorded by itself */
async function logUnrecorded(organizationId: string, houseId: string, auctionId: string, items: DirectItem[], reason: string) {
  const conn = await connectionOfHouse(houseId);
  const link = conn ? await db.externalSale.findFirst({ where: { organizationId, connectionId: conn.id, environment: environmentOf(conn), externalId: auctionId, unlinkedAt: null }, select: { catalogId: true } }) : null;
  const lots = items.map((i) => `לוט ${i.lotNumber ?? "?"} (${usd(i.price)})`).join(", ");
  await db.saleEvent.create({
    data: {
      organizationId,
      catalogId: link?.catalogId ?? null,
      kind: EVENT_KIND,
      data: asJson({ event: "DIRECT_PURCHASE", summary: `קנייה ישירה שלא נרשמה: ${lots}. ${reason}. יש לרשום את הקונה ידנית או לחכות לחשבון`, needsAttention: true, direct: true, lots: items.map((i) => ({ itemId: i.itemId, lotNumber: i.lotNumber, price: i.price })) }),
    },
  });
}

/** a notice about direct purchases arrived: look soon, and again later while the buyer is not yet known */
export function requestDirectSaleLook(organizationId: string, houseId: string, auctionId: string, items: DirectItem[], delays: number[] = DIRECT_LOOK_DELAYS_MS): void {
  const fresh = items.filter((i) => !waitingLots.has(keyOf(organizationId, houseId, auctionId, i.itemId)));
  if (!fresh.length) return;
  for (const i of fresh) waitingLots.set(keyOf(organizationId, houseId, auctionId, i.itemId), i);
  const release = (lots: DirectItem[]) => {
    for (const i of lots) waitingLots.delete(keyOf(organizationId, houseId, auctionId, i.itemId));
  };
  const round = (attempt: number, left: DirectItem[]) => {
    const t = setTimeout(() => {
      void (async () => {
        const r = await lookForDirectSales(organizationId, houseId, auctionId, left);
        const still = left.filter((i) => r.waiting.includes(i.itemId));
        release(left.filter((i) => !still.includes(i)));
        if (!still.length) return;
        if (attempt + 1 < delays.length) return round(attempt + 1, still);
        release(still);
        await logUnrecorded(organizationId, houseId, auctionId, still, r.reason ?? "הקונה לא נמצא");
      })().catch((err) => {
        release(left);
        log.error("bidspirit direct purchase look failed", { err });
      });
    }, delays[attempt]!);
    t.unref?.();
  };
  round(0, fresh);
}
