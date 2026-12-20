import "server-only";
import { db } from "../db";
import { asJson } from "../json";
import { log } from "../log";
import type { DevicePrincipal } from "../auth/principal";
import { importBidspiritCustomers, pullBidspiritDetails } from "./customers";
import { connectionOfHouse, noteConnectionError } from "./connection";
import { PlatformError } from "./platform";
import { EVENT_KIND } from "./events";

/*
 * Keeping the customer list current without reading Bidspirit all the time:
 *   - after a sale notice opened a buyer we did not know, ONE look at the newest users (2 requests) fills in the person;
 *   - once a day, one look at the newest users adds whoever registered since (no notice exists for a registration).
 * "Look at the newest users" = the user list newest first, stopping at the first page with nobody new, so a day with
 * nobody new costs two requests. Only empty fields are ever filled and nobody is changed or removed.
 * Both need the admin sign-in. When it needs a person (verification code, refused password) nothing logs in by itself:
 * the attempt is written in the log and tried again later (an hour after a failure, a day after a success).
 */

const ACTOR_ID = "b1d5b1f7-0000-4000-8000-000000000002";
const actor = (organizationId: string): DevicePrincipal => ({ kind: "device", deviceId: ACTOR_ID, organizationId, deviceName: "ביטספיריט" });

export const DAY_MS = 24 * 60 * 60_000;
export const RETRY_AFTER_FAILURE_MS = 60 * 60_000;
/** a burst of bills opens many buyers: one look covers them all */
const COALESCE_MS = 20_000;

const running = new Set<string>();
const pending = new Map<string, ReturnType<typeof setTimeout>>();

export type PullReason = "after-sale" | "daily";

/** when the next daily look is due, from the last attempt (null = never attempted: due now) */
export function dailyDue(last: { at: Date; ok: boolean } | null, now = new Date()): boolean {
  if (!last) return true;
  return now.getTime() - last.at.getTime() >= (last.ok ? DAY_MS : RETRY_AFTER_FAILURE_MS);
}

async function logPull(organizationId: string, reason: PullReason, ok: boolean, summary: string, extra: Record<string, unknown> = {}) {
  await db.saleEvent.create({ data: { organizationId, kind: EVENT_KIND, data: asJson({ event: "CUSTOMER_PULL", reason, ok, summary, ...(ok ? {} : { needsAttention: true }), ...extra }) } });
}

export async function lastPull(organizationId: string, reason?: PullReason): Promise<{ at: Date; ok: boolean } | null> {
  const row = await db.saleEvent.findFirst({
    where: { organizationId, kind: EVENT_KIND, AND: [{ data: { path: ["event"], equals: "CUSTOMER_PULL" } }, ...(reason ? [{ data: { path: ["reason"], equals: reason } }] : [])] },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, data: true },
  });
  return row ? { at: row.createdAt, ok: (row.data as { ok?: boolean }).ok !== false } : null;
}

/** One look at the newest users, then the full record of the ones just added. Never throws: the result is in the log. */
export async function runCustomerPull(organizationId: string, houseId: string, reason: PullReason): Promise<void> {
  const key = `${organizationId}:${houseId}`;
  if (running.has(key)) return;
  running.add(key);
  try {
    const conn = await connectionOfHouse(houseId);
    if (!conn) return;
    if (conn.mode !== "MOCK" && (!conn.baseUrl || !conn.secretsEnc)) return;
    if (conn.status !== "OK") {
      await logPull(organizationId, reason, false, `משיכת הלקוחות לא רצה: החיבור לביטספיריט דורש טיפול (${conn.statusMessage ?? conn.status}). תיבדק שוב אחרי שהחיבור יתוקן`);
      return;
    }
    const me = actor(organizationId);
    try {
      const rep = await importBidspiritCustomers(me, houseId, { apply: true, recentOnly: true });
      const details = rep.created + rep.linked + rep.updated > 0 ? await pullBidspiritDetails(me, houseId, { limit: 200 }) : null;
      const parts = [`נבדקו ${rep.read} משתמשים חדשים`, rep.created ? `${rep.created} לקוחות חדשים` : null, rep.updated ? `${rep.updated} לקוחות הושלמו` : null, rep.review.length ? `${rep.review.length} לבדיקה ידנית` : null, details?.failed.length ? `${details.failed.length} פרטים מלאים לא נמשכו` : null].filter(Boolean);
      await logPull(organizationId, reason, true, reason === "after-sale" ? `קונה חדש: ${parts.join(", ")}` : `בדיקה יומית: ${parts.join(", ")}`, { created: rep.created, updated: rep.updated, review: rep.review.length });
    } catch (err) {
      if (err instanceof PlatformError) {
        await noteConnectionError(conn.id, err);
        await logPull(organizationId, reason, false, `משיכת הלקוחות נכשלה: ${err.message}`);
      } else {
        log.error("bidspirit customer pull failed", { err });
        await logPull(organizationId, reason, false, "משיכת הלקוחות נכשלה בשגיאה לא צפויה");
      }
    }
  } finally {
    running.delete(key);
  }
}

/** After a sale notice opened a buyer: look soon, once for all the buyers of the same moment. */
export function requestCustomerPull(organizationId: string, houseId: string): void {
  const key = `${organizationId}:${houseId}`;
  if (pending.has(key)) return;
  const timer = setTimeout(() => {
    pending.delete(key);
    void runCustomerPull(organizationId, houseId, "after-sale").catch((err) => log.error("bidspirit customer pull failed", { err }));
  }, COALESCE_MS);
  timer.unref?.();
  pending.set(key, timer);
}

/** Hourly: the daily look, for every house with a working live connection that is due. */
export async function sweepCustomerPulls(): Promise<void> {
  const conns = await db.platformConnection.findMany({ where: { platform: "bidspirit", mode: { not: "MOCK" }, status: "OK", secretsEnc: { not: null }, baseUrl: { not: null } }, select: { organizationId: true, auctionHouseId: true } });
  for (const c of conns) {
    if (dailyDue(await lastPull(c.organizationId, "daily"))) await runCustomerPull(c.organizationId, c.auctionHouseId, "daily");
  }
}
