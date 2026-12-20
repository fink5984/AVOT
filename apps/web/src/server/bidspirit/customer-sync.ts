import "server-only";
import { db } from "../db";
import { asJson } from "../json";
import { log } from "../log";
import type { DevicePrincipal } from "../auth/principal";
import { importBidspiritCustomers, pullBidspiritDetails } from "./customers";
import { connectionOfHouse } from "./connection";
import { PlatformError } from "./platform";
import { EVENT_KIND } from "./events";

/*
 * Keeping the customer list current without reading Bidspirit all the time:
 *   - after a sale notice opened a buyer we did not know, ONE look at the newest users (2 requests) fills in the person;
 *   - once a day, one look at the newest users adds whoever registered since (no notice exists for a registration).
 * "Look at the newest users" = the user list newest first, stopping at the first page with nobody new, so a day with
 * nobody new costs two requests. Only empty fields are ever filled and nobody is changed or removed.
 *
 * These looks never knock on Bidspirit without a live connection: when the connection needs a person (verification
 * code, refused password), or there is no live session, NOTHING runs and nothing is written to the log - no sign-in is
 * attempted and no failure is recorded. What was waiting is simply found again by the hourly check once the connection
 * works (a buyer still carrying the placeholder name, or a day without a look), so it resumes by itself after the
 * person reconnects. Only a connection that works but answers wrongly leaves a failure in the log.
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

/** a buyer opened by a sale notice and not yet filled in (the placeholder name), from the last week */
async function waitingBuyers(organizationId: string): Promise<number> {
  return db.customer.count({ where: { organizationId, needsDetails: true, name: { startsWith: "קונה ביטספיריט " }, createdAt: { gte: new Date(Date.now() - 7 * DAY_MS) } } });
}

/**
 * One look at the newest users, then the full record of the ones just added. Never throws. Runs ONLY on a live
 * connection (status OK and a session that is alive): otherwise it returns without a trace. "waiting" is the hourly
 * retry for buyers still without details: it writes to the log only when it changed something.
 */
export async function runCustomerPull(organizationId: string, houseId: string, reason: PullReason | "waiting"): Promise<void> {
  const key = `${organizationId}:${houseId}`;
  if (running.has(key)) return;
  running.add(key);
  try {
    const conn = await connectionOfHouse(houseId);
    if (!conn) return;
    if (conn.mode !== "MOCK" && (!conn.baseUrl || !conn.secretsEnc)) return;
    if (conn.status !== "OK") return;
    const me = actor(organizationId);
    try {
      const rep = await importBidspiritCustomers(me, houseId, { apply: true, recentOnly: true, autoLogin: false });
      const details = rep.created + rep.linked + rep.updated > 0 ? await pullBidspiritDetails(me, houseId, { limit: 200, autoLogin: false }) : null;
      const changed = rep.created + rep.updated > 0;
      if (reason === "waiting" && !changed) return;
      const parts = [`נבדקו ${rep.read} משתמשים חדשים`, rep.created ? `${rep.created} לקוחות חדשים` : null, rep.updated ? `${rep.updated} לקוחות הושלמו` : null, rep.review.length ? `${rep.review.length} לבדיקה ידנית` : null, details?.failed.length ? `${details.failed.length} פרטים מלאים לא נמשכו` : null].filter(Boolean);
      const label = reason === "daily" ? "בדיקה יומית" : "קונה חדש";
      await logPull(organizationId, reason === "waiting" ? "after-sale" : reason, true, `${label}: ${parts.join(", ")}`, { created: rep.created, updated: rep.updated, review: rep.review.length });
    } catch (err) {
      // no live connection after all (an ended session, a code needed): not a failure to record, and nothing to flip
      if (err instanceof PlatformError && (err.kind === "auth" || err.kind === "mfa")) return;
      log.error("bidspirit customer pull failed", { err });
      await logPull(organizationId, reason === "waiting" ? "after-sale" : reason, false, err instanceof PlatformError ? `משיכת הלקוחות נכשלה: ${err.message}` : "משיכת הלקוחות נכשלה בשגיאה לא צפויה");
    }
  } finally {
    running.delete(key);
  }
}

/** After a sale notice opened a buyer: look soon, once for all the buyers of the same moment (if the connection is live). */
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

/** The hourly decision for one house: the daily look when a day passed, or the retry for buyers still without details. */
export async function pullIfNeeded(organizationId: string, houseId: string): Promise<"daily" | "waiting" | null> {
  if (dailyDue(await lastPull(organizationId, "daily"))) {
    await runCustomerPull(organizationId, houseId, "daily");
    return "daily";
  }
  if (await waitingBuyers(organizationId)) {
    await runCustomerPull(organizationId, houseId, "waiting");
    return "waiting";
  }
  return null;
}

/** Hourly, for every house whose live connection works (a connection that needs a person is not even looked at). */
export async function sweepCustomerPulls(): Promise<void> {
  const conns = await db.platformConnection.findMany({ where: { platform: "bidspirit", mode: { not: "MOCK" }, status: "OK", secretsEnc: { not: null }, baseUrl: { not: null } }, select: { organizationId: true, auctionHouseId: true } });
  for (const c of conns) await pullIfNeeded(c.organizationId, c.auctionHouseId);
}
