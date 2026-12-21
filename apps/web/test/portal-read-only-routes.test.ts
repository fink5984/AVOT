import { describe, expect, it, vi } from "vitest";

/*
 * The portal's API guard: an account opened for viewing only reads freely, and every other request is refused at the door,
 * whatever the route does. The only exception is a route that says so (the account's own password).
 */
const session = vi.hoisted(() => ({ user: null as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "token" }) }) }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`); } }));
vi.mock("@/server/auth/session", () => ({ SESSION_COOKIE: "avot_session", resolveSessionToken: async () => session.user }));

const account = (portalReadOnly: boolean) => ({ sessionId: "s", userId: "u", organizationId: "o", name: "n", email: "e@example.test", role: "CONSIGNOR", consignorId: "c", portalReadOnly, houseIds: null, extraPermissions: [] });
const req = (method: string) => new Request("http://localhost/api/portal/books/x", { method });

describe("authenticatePortal for a viewing-only account", () => {
  it("lets it read, refuses every write, and keeps its own password open", async () => {
    const { authenticatePortal } = await import("@/server/auth/principal");
    session.user = account(true);
    for (const m of ["GET", "HEAD"]) await expect(authenticatePortal(req(m))).resolves.toMatchObject({ portalReadOnly: true });
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) await expect(authenticatePortal(req(m))).rejects.toThrow(/לצפייה בלבד/);
    await expect(authenticatePortal(req("POST"), { allowReadOnlyWrite: true })).resolves.toBeTruthy();
  });

  it("an account that edits is not held back", async () => {
    const { authenticatePortal } = await import("@/server/auth/principal");
    session.user = account(false);
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) await expect(authenticatePortal(req(m))).resolves.toBeTruthy();
  });
});
