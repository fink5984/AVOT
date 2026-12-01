import "server-only";
import { z } from "zod";
import { db } from "../db";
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
});

function assertManage(user: UserPrincipal) {
  if (!canUser(user, "consignorPortal.manage")) throw forbidden();
}

async function consignorOf(user: UserPrincipal, consignorId: string) {
  const c = await db.consignor.findFirst({ where: { id: consignorId, organizationId: user.organizationId }, select: { id: true, name: true, archivedAt: true } });
  if (!c) throw notFound("המפקיד");
  return c;
}

export interface PortalAccessDto {
  users: { id: string; name: string; email: string; status: "ACTIVE" | "INVITED" | "DISABLED"; lastActiveAt: string | null; createdAt: string }[];
  invites: { id: string; name: string; email: string; createdAt: string; expiresAt: string; expired: boolean }[];
}

export async function listPortalAccess(user: UserPrincipal, consignorId: string): Promise<PortalAccessDto> {
  assertManage(user);
  await consignorOf(user, consignorId);
  const [users, invites] = await Promise.all([
    db.user.findMany({ where: { organizationId: user.organizationId, consignorId, role: "CONSIGNOR" }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, email: true, status: true, lastActiveAt: true, createdAt: true } }),
    db.invite.findMany({ where: { organizationId: user.organizationId, consignorId, role: "CONSIGNOR", acceptedAt: null, revokedAt: null }, orderBy: { createdAt: "desc" } }),
  ]);
  const now = Date.now();
  return {
    users: users.map((u) => ({ ...u, lastActiveAt: u.lastActiveAt?.toISOString() ?? null, createdAt: u.createdAt.toISOString() })),
    invites: invites.map((i) => ({ id: i.id, name: i.name, email: i.email, createdAt: i.createdAt.toISOString(), expiresAt: i.expiresAt.toISOString(), expired: i.expiresAt.getTime() < now })),
  };
}

async function issueInvite(user: UserPrincipal, consignorId: string, name: string, email: string) {
  const token = randomToken(24);
  await db.$transaction(async (tx) => {
    // one live link per person: an older, unused link for the same email stops working
    await tx.invite.updateMany({ where: { organizationId: user.organizationId, email, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.invite.create({
      data: { organizationId: user.organizationId, email, name, role: "CONSIGNOR", consignorId, tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + INVITE_TTL_MS), createdById: user.userId },
    });
  });
  return { url: `${env().APP_URL}/invite/${token}`, expiresInDays: 7 };
}

/** "יצירת משתמש למפקיד": a portal invitation for this consignor. The link is shown once, to be copied and sent. */
export async function createPortalInvite(user: UserPrincipal, consignorId: string, input: z.infer<typeof portalInviteSchema>) {
  assertManage(user);
  const c = await consignorOf(user, consignorId);
  if (c.archivedAt) throw new AppError("VALIDATION", "המפקיד בארכיון. שחזרו אותו מהארכיון לפני מתן גישה לפורטל.");
  const existing = await db.user.findUnique({ where: { email: input.email }, select: { id: true, consignorId: true } });
  if (existing) {
    throw new AppError("CONFLICT", existing.consignorId === consignorId ? "למשתמש עם אימייל זה כבר יש גישה למפקיד הזה." : "כתובת האימייל כבר משמשת משתמש אחר במערכת.");
  }
  const link = await issueInvite(user, consignorId, input.name, input.email);
  await audit(user, { action: "consignor.portal_invited", entityType: "consignor", entityId: consignorId, data: { email: input.email, name: input.name } });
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
  const link = await issueInvite(user, consignorId, inv.name, inv.email);
  await audit(user, { action: "consignor.portal_invite_renewed", entityType: "consignor", entityId: consignorId, data: { email: inv.email } });
  return link;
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
  await db.user.update({ where: { id: u.id }, data: { status: active ? "ACTIVE" : "DISABLED" } });
  if (!active) await destroyAllSessionsForUser(u.id);
  await audit(user, { action: active ? "consignor.portal_enabled" : "consignor.portal_disabled", entityType: "consignor", entityId: consignorId, data: { userId: u.id, email: u.email } });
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
