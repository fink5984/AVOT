import "server-only";
import { z } from "zod";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import type { UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { verifyPassword } from "../auth/password";
import { assertFailureBudget, recordFailure } from "../rate-limit";
import { israelToday } from "./consignor-sale-state";

/*
 * A lot in front of the public is locked for EVERYBODY - its text and its starting price: published on Bidspirit
 * (Catalog.publishedAt), or from the sale day on. A manager (ADMIN) opens ONE lot for the person at the screen by
 * typing their own email and password, for half an hour; logged. Unsold lots are after-sale work and not locked here.
 * A SOLD lot (and a sold book) is locked for good: its text, details and price cannot be changed by anybody, a manager included,
 * and there is no opening for it - the record of what was sold and to whom is not edited afterwards (only the physical work
 * after the sale - place, picking, shipping, payment - goes on). Cancelling the sale is what frees it.
 * The synchronization and the recording of sale results do not pass through this guard.
 */

export const PUBLISH_LOCK_MESSAGE = "הקטלוג פורסם לציבור: התוכן והמחיר נעולים. מנהל יכול לפתוח את הפריט לעריכה באימות סיסמה.";
export const SOLD_LOCK_MESSAGE = "הפריט נמכר: התוכן, הפרטים והמחיר נעולים לגמרי, ואי אפשר לערוך אותם. גם מנהל לא יכול.";
export const UNLOCK_MINUTES = 30;

type Who = { organizationId: string; userId?: string };
const locked = (lot: { commercialStatus: string; catalog: { publishedAt: Date | null; saleDate: Date | null } }) => {
  const day = lot.catalog.saleDate?.toISOString().slice(0, 10);
  return (lot.commercialStatus === "ASSIGNED" || lot.commercialStatus === "OFFERED") && (!!lot.catalog.publishedAt || (!!day && day <= israelToday()));
};

const select = { id: true, commercialStatus: true, assignmentStatus: true, unlockedUntil: true, unlockedForId: true, catalog: { select: { publishedAt: true, saleDate: true, auctionHouseId: true } } } as const;

export type PublishLock = { lotId: string; open: boolean; until: string | null; /** sold: locked for good, nothing opens it */ sold?: boolean };
/** the words for a lock on screen: a sold one cannot be opened, a published one can by a manager */
export const lockMessage = (l: { open: boolean; sold?: boolean }) => (l.sold ? SOLD_LOCK_MESSAGE : PUBLISH_LOCK_MESSAGE);

/** null = not locked; otherwise whether this person holds an unexpired opening, and until when (a sold lot is locked and never open) */
export async function publishLockOfLot(user: Who, lotId: string, tx: Tx = db): Promise<PublishLock | null> {
  const sold = await tx.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId, commercialStatus: "SOLD" }, select: { id: true } });
  if (sold) return { lotId: sold.id, open: false, until: null, sold: true };
  const lot = await tx.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId, assignmentStatus: "ACTIVE" }, select });
  if (!lot || !locked(lot)) return null;
  const open = !!user.userId && lot.unlockedForId === user.userId && !!lot.unlockedUntil && lot.unlockedUntil > new Date();
  return { lotId: lot.id, open, until: open ? lot.unlockedUntil!.toISOString() : null };
}

export async function publishLockOfBook(user: Who, itemId: string, tx: Tx = db): Promise<PublishLock | null> {
  // a sold book: locked for good, whatever lot it sits in (a legacy sale has none)
  const item = await tx.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId, commercialStatus: "SOLD" }, select: { id: true } });
  if (item) {
    const lot = await tx.lotMember.findFirst({ where: { inventoryItemId: itemId, organizationId: user.organizationId, removedAt: null }, orderBy: { addedAt: "desc" }, select: { lotId: true } });
    return { lotId: lot?.lotId ?? "", open: false, until: null, sold: true };
  }
  const m = await tx.lotMember.findFirst({ where: { inventoryItemId: itemId, organizationId: user.organizationId, isActive: true, removedAt: null }, select: { lotId: true } });
  return m ? publishLockOfLot(user, m.lotId, tx) : null;
}

const refuse = () => new AppError("FORBIDDEN", PUBLISH_LOCK_MESSAGE, { code: "PUBLISHED_LOCKED" });

/** Before a change is allowed: if the catalog is linked and not known to be published, the sale is read (at most once in ten minutes). Not inside a transaction. */
async function freshen(orgId: string, lotId: string) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: orgId }, select: { catalogId: true } });
  if (!lot) return;
  const { freshenPublication } = await import("../bidspirit/publication");
  await freshenPublication(lot.catalogId);
}

const refuseSold = () => new AppError("FORBIDDEN", SOLD_LOCK_MESSAGE, { code: "SOLD_LOCKED" });

/** Content, details and price of a sold lot cannot be changed - by anybody, no opening exists. */
export async function assertLotNotSold(user: Who, lotId: string, tx: Tx = db) {
  if (await tx.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId, commercialStatus: "SOLD" }, select: { id: true } })) throw refuseSold();
}

/** The same for a book: sold (in a lot, or an old sale with none). */
export async function assertBookNotSold(user: Who, itemId: string, tx: Tx = db) {
  if (await tx.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId, commercialStatus: "SOLD" }, select: { id: true } })) throw refuseSold();
}

export async function assertLotNotPublished(user: Who, lotId: string, tx?: Tx) {
  await assertLotNotSold(user, lotId, tx ?? db);
  if (!tx) await freshen(user.organizationId, lotId);
  const l = await publishLockOfLot(user, lotId, tx ?? db);
  if (l && !l.open) throw refuse();
}

export async function assertBookNotPublished(user: Who, itemId: string, tx?: Tx) {
  await assertBookNotSold(user, itemId, tx ?? db);
  if (!tx) {
    const m = await db.lotMember.findFirst({ where: { inventoryItemId: itemId, organizationId: user.organizationId, isActive: true, removedAt: null }, select: { lotId: true } });
    if (m) await freshen(user.organizationId, m.lotId);
  }
  const l = await publishLockOfBook(user, itemId, tx ?? db);
  if (l && !l.open) throw refuse();
}

export const ORDER_LOCK_MESSAGE = "הקטלוג פורסם לציבור: סדר הפריטים והמספרים נעול ואי אפשר לשנות אותו.";

/** The order and numbers of a published catalog (or from its sale day) cannot be changed by anybody; no opening for a manager. */
export async function assertCatalogOrderNotPublished(user: Who, catalogId: string) {
  await (await import("../bidspirit/publication")).freshenPublication(catalogId);
  const c = await db.catalog.findFirst({ where: { id: catalogId, organizationId: user.organizationId }, select: { publishedAt: true, saleDate: true } });
  if (!c) return;
  const day = c.saleDate?.toISOString().slice(0, 10);
  if (c.publishedAt || (day && day <= israelToday())) throw new AppError("FORBIDDEN", ORDER_LOCK_MESSAGE, { code: "ORDER_LOCKED" });
}

export const MOVE_LOCK_MESSAGE = "הקטלוג פורסם לציבור: אי אפשר להעביר פריטים אל הקטלוג או ממנו.";
const dayPassed = (c: { saleDate: Date | null }) => { const d = c.saleDate?.toISOString().slice(0, 10); return !!d && d <= israelToday(); };

/** Reads the sale of the catalogs involved (at most once in ten minutes each), so a publication of a moment ago is known. Not inside a transaction. */
export async function freshenCatalogs(catalogIds: string[]) {
  const { freshenPublication } = await import("../bidspirit/publication");
  for (const id of new Set(catalogIds)) await freshenPublication(id);
}

/**
 * A move of a book between catalogs: refused when the catalog it leaves is published (and the lot is still on offer),
 * or when the catalog it enters is published. Nobody can open it, a manager included. After the sale (sold / unsold) it is free.
 */
export async function assertMoveAllowed(from: { commercialStatus: string; catalog: { publishedAt: Date | null; saleDate: Date | null } } | null, to: { publishedAt: Date | null; saleDate: Date | null }) {
  const leaving = !!from && (from.commercialStatus === "ASSIGNED" || from.commercialStatus === "OFFERED") && (!!from.catalog.publishedAt || dayPassed(from.catalog));
  const entering = !!to.publishedAt || dayPassed(to);
  if (leaving || entering) throw new AppError("FORBIDDEN", MOVE_LOCK_MESSAGE, { code: "MOVE_LOCKED" });
}

export const unlockSchema = z.object({ approval: z.object({ email: z.string().trim().toLowerCase().max(200), password: z.string().min(1).max(200) }) });

export async function unlockPublishedLot(user: UserPrincipal, lotId: string, input: z.infer<typeof unlockSchema>) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, select });
  if (!lot) throw notFound("הפריט");
  assertHouse(user, lot.catalog.auctionHouseId);
  if (lot.commercialStatus === "SOLD") throw refuseSold();
  const window = 15 * 60_000;
  const keys = [`publish-unlock:user:${user.userId}`, `publish-unlock:email:${input.approval.email}`];
  for (const k of keys) assertFailureBudget(k, 5, window);
  const approver = await db.user.findUnique({ where: { email: input.approval.email } });
  const ok = !!approver?.passwordHash && (await verifyPassword(input.approval.password, approver.passwordHash));
  if (!ok || !approver || approver.organizationId !== user.organizationId || approver.status !== "ACTIVE" || approver.role !== "ADMIN") {
    for (const k of keys) recordFailure(k, window);
    await audit(user, { action: "lot.unlock_denied", entityType: "lot", entityId: lotId, lotId, data: { approverEmail: input.approval.email } });
    // 403, not 401: a failed approval must not log the requesting user out
    throw new AppError("FORBIDDEN", "אימות המנהל נכשל: אימייל או סיסמה שגויים, או שהמשתמש אינו מנהל.");
  }
  const until = new Date(Date.now() + UNLOCK_MINUTES * 60_000);
  await db.lot.update({ where: { id: lotId }, data: { unlockedUntil: until, unlockedForId: user.userId } });
  await audit(user, { action: "lot.unlocked", entityType: "lot", entityId: lotId, lotId, data: { approvedById: approver.id, approvedBy: approver.name, until: until.toISOString() } });
  return { until: until.toISOString() };
}
