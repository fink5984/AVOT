import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "../db";
import { sha256Hex } from "../crypto";
import { AppError, forbidden } from "../errors";
import { canUser, type Permission } from "./permissions";
import { resolveSessionToken, SESSION_COOKIE, type SessionUser } from "./session";

export type UserPrincipal = SessionUser & { kind: "user" };
export interface DevicePrincipal {
  kind: "device";
  deviceId: string;
  organizationId: string;
  deviceName: string;
}
export type Principal = UserPrincipal | DevicePrincipal;

/** Current user for Server Components (memoised per request). */
export const getCurrentUser = cache(async (): Promise<UserPrincipal | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const user = await resolveSessionToken(token);
  return user ? { ...user, kind: "user" } : null;
});

/*
 * CONSIGNOR accounts (the consignor portal) are kept out of the internal system HERE, by default, and not by each route:
 * every internal page goes through requirePageUser (a consignor is sent to /portal) and every internal API through
 * authenticate / authenticateUser (a consignor gets 403), whatever permission the route asks for or forgets to ask for.
 * canUser also never grants a consignor anything. The portal has its own entry points (requirePortalPage /
 * authenticatePortal below) that return only the consignor's own books (services/consignor-portal.ts).
 */
export const isConsignorAccount = (u: { role: string }) => u.role === "CONSIGNOR";

/** For pages: redirect to login when signed out, 403 page when not permitted. */
export async function requirePageUser(permission?: Permission): Promise<UserPrincipal> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (isConsignorAccount(user)) redirect("/portal");
  if (permission && !canUser(user, permission)) redirect("/?denied=1");
  return user;
}

/** For API route handlers. Accepts a session cookie or a device bearer token. Never a consignor's session (portal only). */
export async function authenticate(req: Request, opts: { allowDevice?: boolean } = {}): Promise<Principal> {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    if (!opts.allowDevice) throw new AppError("UNAUTHENTICATED", "נדרשת התחברות");
    const device = await db.device.findUnique({ where: { tokenHash: sha256Hex(auth.slice(7).trim()) } });
    if (!device || device.revokedAt) throw new AppError("UNAUTHENTICATED", "עמדת הצילום אינה מורשית או בוטלה");
    return { kind: "device", deviceId: device.id, organizationId: device.organizationId, deviceName: device.name };
  }
  const user = await getCurrentUser();
  if (!user) throw new AppError("UNAUTHENTICATED", "נדרשת התחברות");
  if (isConsignorAccount(user)) throw forbidden();
  return user;
}

/** A signed-in consignor (portal) with the consignor they belong to. */
export type PortalPrincipal = UserPrincipal & { role: "CONSIGNOR"; consignorId: string };

function asPortal(user: UserPrincipal | null): PortalPrincipal | null {
  if (!user || !isConsignorAccount(user) || !user.consignorId) return null;
  return user as PortalPrincipal;
}

/** Portal pages: signed-out → login; a staff account → the internal system (it has no portal of its own). */
export async function requirePortalPage(): Promise<PortalPrincipal> {
  const user = await getCurrentUser();
  if (!user) redirect("/login?next=/portal");
  const p = asPortal(user);
  if (!p) redirect("/");
  return p;
}

/** Portal API routes: only an active consignor account. The consignor scope is the one stored on the user, never a request value. */
export async function authenticatePortal(req: Request, opts: { allowReadOnlyWrite?: boolean } = {}): Promise<PortalPrincipal> {
  if (req.headers.get("authorization")?.startsWith("Bearer ")) throw forbidden();
  const user = await getCurrentUser();
  if (!user) throw new AppError("UNAUTHENTICATED", "נדרשת התחברות");
  const p = asPortal(user);
  if (!p) throw forbidden();
  // an account opened for viewing only: reading is open, every other request is refused here, whatever the route does
  // (a route that must stay open to it, the account's own password, says so)
  if (p.portalReadOnly && !opts.allowReadOnlyWrite && req.method !== "GET" && req.method !== "HEAD") throw new AppError("FORBIDDEN", PORTAL_READ_ONLY_MESSAGE, { code: "PORTAL_READ_ONLY" });
  return p;
}

export const PORTAL_READ_ONLY_MESSAGE = "החשבון שלכם הוא לצפייה בלבד, ולכן אי אפשר לערוך או לשנות בו דבר.";

export async function authenticateUser(req: Request, permission?: Permission): Promise<UserPrincipal> {
  const p = await authenticate(req);
  if (p.kind !== "user") throw forbidden();
  if (permission && !canUser(p, permission)) throw forbidden();
  return p;
}

export function assertCan(p: Principal, permission: Permission) {
  // devices are only ever allowed to upload captures/heartbeats; specific routes check that explicitly
  if (p.kind === "device") throw forbidden();
  if (!canUser(p, permission)) throw forbidden();
}
