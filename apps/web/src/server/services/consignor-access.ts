import "server-only";
import { z } from "zod";
import { db, type Tx } from "../db";
import { randomToken, sha256Hex } from "../crypto";
import { AppError, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { env } from "../env";
import type { UserPrincipal } from "../auth/principal";
import { canUser } from "../auth/permissions";
import { destroyAllSessionsForUser } from "../auth/session";
import { createResetLink } from "./users";

/*
 * "גישה לפורטל המפקיד" on a consignor card. A portal account is an ordinary User with role CONSIGNOR, bound to this
 * consignor by User.consignorId (never by email or name), created through the SAME invitation flow as staff: the admin
 * gets a link (no mail service is configured, so it is copied and sent by hand; no password ever travels), the person
 * chooses a password on /invite/<token>, and logs in on the normal login page. Several accounts per consignor are fine
 * (the consignor and an assistant). Disabling ends every session at once; nothing of the account's history is deleted.
 */

const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

export const portalInviteSchema = z.object({
  name: z.string().trim().min(1, "שם נדרש").max(100),
  email: z.string().trim().toLowerCase().email("כתובת אימייל לא תקינה").max(200),
  /** "צפייה בלבד": the account sees the consignor's books and can change nothing */
  readOnly: z.boolean().default(false),
});

function assertManage(user: UserPrincipal) {
  if (!canUser(user, "consignorPortal.manage")) throw forbidden();
}

async function consignorOf(user: UserPrincipal, consignorId: string) {
  const c = await db.consignor.findFirst({ where: { id: consignorId, organizationId: user.organizationId }, select: { id: true, name: true, archivedAt: true } });
  if (!c) throw notFound("המפקיד");
  return c;
}

export interface SelfManagedDto {
  enabled: boolean;
  /** shown only while at least one portal account is active (or the setting is on) */
  activeAccounts: number;
  changedAt: string | null;
  changedByName: string | null;
  /** consignor proposals still waiting: they stay with a system admin while the setting is on */
  openRequests: number;
}

export interface PortalAccessDto {
  /** "ניהול עצמאי של תוכן קטלוגי": null for anybody but a system ADMIN, and while no portal account is active */
  selfManaged: SelfManagedDto | null;
  users: { id: string; name: string; email: string; status: "ACTIVE" | "INVITED" | "DISABLED"; readOnly: boolean; lastActiveAt: string | null; createdAt: string }[];
  invites: { id: string; name: string; email: string; readOnly: boolean; createdAt: string; expiresAt: string; expired: boolean }[];
}

export async function listPortalAccess(user: UserPrincipal, consignorId: string): Promise<PortalAccessDto> {
  assertManage(user);
  await consignorOf(user, consignorId);
  const [users, invites] = await Promise.all([
    db.user.findMany({ where: { organizationId: user.organizationId, consignorId, role: "CONSIGNOR" }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, email: true, status: true, portalReadOnly: true, lastActiveAt: true, createdAt: true } }),
    db.invite.findMany({ where: { organizationId: user.organizationId, consignorId, role: "CONSIGNOR", acceptedAt: null, revokedAt: null }, orderBy: { createdAt: "desc" } }),
  ]);
  const now = Date.now();
  // only an account that can edit counts for "ניהול עצמאי": a viewing-only account cannot write or approve the text
  const activeAccounts = users.filter((u) => u.status === "ACTIVE" && !u.portalReadOnly).length;
  let selfManaged: SelfManagedDto | null = null;
  if (user.role === "ADMIN") {
    const c = await db.consignor.findUniqueOrThrow({ where: { id: consignorId }, select: { selfManagedCatalog: true, selfManagedChangedAt: true, selfManagedChangedById: true } });
    if (activeAccounts > 0 || c.selfManagedCatalog) {
      const [by, openRequests] = await Promise.all([
        c.selfManagedChangedById ? db.user.findUnique({ where: { id: c.selfManagedChangedById }, select: { name: true } }) : Promise.resolve(null),
        db.consignorChangeRequest.count({ where: { organizationId: user.organizationId, consignorId, status: { in: ["SUBMITTED", "IN_REVIEW"] } } }),
      ]);
      selfManaged = { enabled: c.selfManagedCatalog, activeAccounts, changedAt: c.selfManagedChangedAt?.toISOString() ?? null, changedByName: by?.name ?? null, openRequests };
    }
  }
  return {
    selfManaged,
    users: users.map(({ portalReadOnly, ...u }) => ({ ...u, readOnly: portalReadOnly, lastActiveAt: u.lastActiveAt?.toISOString() ?? null, createdAt: u.createdAt.toISOString() })),
    invites: invites.map((i) => ({ id: i.id, name: i.name, email: i.email, readOnly: i.portalReadOnly, createdAt: i.createdAt.toISOString(), expiresAt: i.expiresAt.toISOString(), expired: i.expiresAt.getTime() < now })),
  };
}

async function issueInvite(user: UserPrincipal, consignorId: string, name: string, email: string, readOnly: boolean) {
  const token = randomToken(24);
  await db.$transaction(async (tx) => {
    // one live link per person: an older, unused link for the same email stops working
    await tx.invite.updateMany({ where: { organizationId: user.organizationId, email, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.invite.create({
      data: { organizationId: user.organizationId, email, name, role: "CONSIGNOR", consignorId, portalReadOnly: readOnly, tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + INVITE_TTL_MS), createdById: user.userId },
    });
  });
  return { url: `${env().APP_URL}/invite/${token}`, expiresInDays: 7 };
}

/** "יצירת משתמש למפקיד": a portal invitation for this consignor. The link is shown once, to be copied and sent. */
export async function createPortalInvite(user: UserPrincipal, consignorId: string, input: z.input<typeof portalInviteSchema>) {
  assertManage(user);
  const c = await consignorOf(user, consignorId);
  if (c.archivedAt) throw new AppError("VALIDATION", "המפקיד בארכיון. שחזרו אותו מהארכיון לפני מתן גישה לפורטל.");
  const existing = await db.user.findUnique({ where: { email: input.email }, select: { id: true, consignorId: true } });
  if (existing) {
    throw new AppError("CONFLICT", existing.consignorId === consignorId ? "למשתמש עם אימייל זה כבר יש גישה למפקיד הזה." : "כתובת האימייל כבר משמשת משתמש אחר במערכת.");
  }
  const link = await issueInvite(user, consignorId, input.name, input.email, input.readOnly ?? false);
  await audit(user, { action: "consignor.portal_invited", entityType: "consignor", entityId: consignorId, data: { email: input.email, name: input.name, readOnly: input.readOnly ?? false } });
  return link;
}

async function inviteOf(user: UserPrincipal, consignorId: string, inviteId: string) {
  const inv = await db.invite.findFirst({ where: { id: inviteId, organizationId: user.organizationId, consignorId, role: "CONSIGNOR" } });
  if (!inv || inv.acceptedAt || inv.revokedAt) throw notFound("ההזמנה");
  return inv;
}

/** "יצירת קישור חדש": replaces an unused (or expired) invitation link. */
export async function renewPortalInvite(user: UserPrincipal, consignorId: string, inviteId: string) {
  assertManage(user);
  await consignorOf(user, consignorId);
  const inv = await inviteOf(user, consignorId, inviteId);
  const link = await issueInvite(user, consignorId, inv.name, inv.email, inv.portalReadOnly);
  await audit(user, { action: "consignor.portal_invite_renewed", entityType: "consignor", entityId: consignorId, data: { email: inv.email } });
  return link;
}

/** "צפייה בלבד" / "עריכה" for an invitation not yet accepted: the link stays the same, the kind is read when the account is made. */
export async function setPortalInviteReadOnly(user: UserPrincipal, consignorId: string, inviteId: string, readOnly: boolean) {
  assertManage(user);
  await consignorOf(user, consignorId);
  const inv = await inviteOf(user, consignorId, inviteId);
  await db.invite.update({ where: { id: inv.id }, data: { portalReadOnly: readOnly } });
  await audit(user, { action: readOnly ? "consignor.portal_invite_read_only" : "consignor.portal_invite_editing", entityType: "consignor", entityId: consignorId, data: { email: inv.email } });
}

export async function revokePortalInvite(user: UserPrincipal, consignorId: string, inviteId: string) {
  assertManage(user);
  await consignorOf(user, consignorId);
  const inv = await inviteOf(user, consignorId, inviteId);
  await db.invite.update({ where: { id: inv.id }, data: { revokedAt: new Date() } });
  await audit(user, { action: "consignor.portal_invite_revoked", entityType: "consignor", entityId: consignorId, data: { email: inv.email } });
}

async function portalUserOf(user: UserPrincipal, consignorId: string, userId: string) {
  const u = await db.user.findFirst({ where: { id: userId, organizationId: user.organizationId, consignorId, role: "CONSIGNOR" } });
  if (!u) throw notFound("המשתמש");
  return u;
}

/** "השבתה" / "הפעלה מחדש". Disabling ends the account's sessions immediately (every request re-reads the status too). */
export async function setPortalUserActive(user: UserPrincipal, consignorId: string, userId: string, active: boolean) {
  assertManage(user);
  await consignorOf(user, consignorId);
  const u = await portalUserOf(user, consignorId, userId);
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: u.id }, data: { status: active ? "ACTIVE" : "DISABLED" } });
    // the last active account is gone: nobody could edit or approve the text any more, so the restriction ends here and now
    if (!active) await releaseSelfManagedIfNoAccount(tx, user, consignorId, "החשבון הפעיל האחרון של המפקיד הושבת");
  });
  if (!active) await destroyAllSessionsForUser(u.id);
  await audit(user, { action: active ? "consignor.portal_enabled" : "consignor.portal_disabled", entityType: "consignor", entityId: consignorId, data: { userId: u.id, email: u.email } });
}

/** "צפייה בלבד" / "עריכה": changes the kind of an existing account. It takes effect on the account's next request. */
export async function setPortalUserReadOnly(user: UserPrincipal, consignorId: string, userId: string, readOnly: boolean) {
  assertManage(user);
  await consignorOf(user, consignorId);
  const u = await portalUserOf(user, consignorId, userId);
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: u.id }, data: { portalReadOnly: readOnly } });
    // the last account that could edit became a viewing-only one: nobody could write or approve the text any more
    if (readOnly) await releaseSelfManagedIfNoAccount(tx, user, consignorId, "החשבון האחרון שיכול לערוך הוגדר כצפייה בלבד");
  });
  await audit(user, { action: readOnly ? "consignor.portal_read_only" : "consignor.portal_editing", entityType: "consignor", entityId: consignorId, data: { userId: u.id, email: u.email } });
}

/** After an account was disabled: when no active account is left, "ניהול עצמאי" is switched off and written to the log. */
export async function releaseSelfManagedIfNoAccount(tx: Tx, actor: UserPrincipal, consignorId: string, reason: string) {
  const c = await tx.consignor.findUnique({ where: { id: consignorId }, select: { selfManagedCatalog: true } });
  if (!c?.selfManagedCatalog) return false;
  if ((await tx.user.count({ where: { consignorId, role: "CONSIGNOR", status: "ACTIVE", portalReadOnly: false } })) > 0) return false;
  await tx.consignor.update({ where: { id: consignorId }, data: { selfManagedCatalog: false, selfManagedChangedAt: new Date(), selfManagedChangedById: actor.userId } });
  await audit(actor, { action: "consignor.self_managed_disabled", entityType: "consignor", entityId: consignorId, data: { automatic: true, reason } }, tx);
  return true;
}

export const selfManagedSchema = z.object({ enabled: z.boolean() });

/**
 * "ניהול עצמאי של תוכן קטלוגי": ONLY a system ADMIN (the role itself: it can be granted to nobody else, not even as an individual
 * permission), only for a consignor with at least one ACTIVE portal account (an invitation not yet accepted is not an account).
 * Applies to every book of the consignor, present and future. Both directions are written to the log with who and when.
 */
export async function setSelfManagedCatalog(user: UserPrincipal, consignorId: string, input: z.infer<typeof selfManagedSchema>) {
  if (user.role !== "ADMIN") throw forbidden();
  await consignorOf(user, consignorId);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Consignor" WHERE id = ${consignorId}::uuid FOR UPDATE`;
    const c = await tx.consignor.findUniqueOrThrow({ where: { id: consignorId }, select: { selfManagedCatalog: true } });
    if (c.selfManagedCatalog === input.enabled) return { enabled: c.selfManagedCatalog };
    if (input.enabled) {
      const active = await tx.user.count({ where: { organizationId: user.organizationId, consignorId, role: "CONSIGNOR", status: "ACTIVE", portalReadOnly: false } });
      if (!active) throw new AppError("VALIDATION", "אי אפשר להפעיל ניהול עצמאי כשאין למפקיד חשבון פעיל בפורטל שיכול לערוך. הזמנה שטרם הופעלה, וחשבון לצפייה בלבד, אינם נחשבים.", { code: "NO_ACTIVE_ACCOUNT" });
    }
    await tx.consignor.update({ where: { id: consignorId }, data: { selfManagedCatalog: input.enabled, selfManagedChangedAt: new Date(), selfManagedChangedById: user.userId } });
    const open = await tx.consignorChangeRequest.count({ where: { organizationId: user.organizationId, consignorId, status: { in: ["SUBMITTED", "IN_REVIEW"] } } });
    await audit(user, { action: input.enabled ? "consignor.self_managed_enabled" : "consignor.self_managed_disabled", entityType: "consignor", entityId: consignorId, data: { automatic: false, openRequests: open } }, tx);
    return { enabled: input.enabled };
  });
}

/** "איפוס גישה": signs the account out everywhere and issues a link to choose a new password (2 hours). */
export async function resetPortalUser(user: UserPrincipal, consignorId: string, userId: string) {
  assertManage(user);
  await consignorOf(user, consignorId);
  const u = await portalUserOf(user, consignorId, userId);
  if (u.status === "DISABLED") throw new AppError("VALIDATION", "הגישה מושבתת. הפעילו אותה מחדש לפני איפוס.");
  await destroyAllSessionsForUser(u.id);
  const link = await createResetLink(user, u.id);
  await audit(user, { action: "consignor.portal_reset", entityType: "consignor", entityId: consignorId, data: { userId: u.id, email: u.email } });
  return link;
}
