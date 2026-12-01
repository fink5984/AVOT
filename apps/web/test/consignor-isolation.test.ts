import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PERMISSIONS, canUser } from "@/server/auth/permissions";

/*
 * Consignor accounts are kept out of the internal system by the auth layer itself (principal.ts), not route by route.
 * These checks keep that structure honest as new code is added:
 *  - no role list grants a permission to CONSIGNOR, and canUser never does (even with extra permissions);
 *  - every internal API route authenticates through authenticate / authenticateUser (which refuse a consignor);
 *    nothing reads the session directly;
 *  - the portal routes authenticate ONLY through authenticatePortal and use ONLY the portal service (which returns
 *    hand-picked fields), never the internal services that return whole rows.
 */

const root = path.resolve(__dirname, "../src");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}
const rel = (p: string) => path.relative(root, p).split(path.sep).join("/");
const read = (p: string) => readFileSync(p, "utf8");
const routes = walk(path.join(root, "app/api")).filter((f) => f.endsWith("route.ts"));

/** routes that are public by design: sign in, invitations, health, agent pairing / download, and the HMAC-signed short-lived file links (minted only after an authorised, permission-checked request) */
const PUBLIC = new Set(["app/api/auth/login/route.ts", "app/api/auth/logout/route.ts", "app/api/auth/invite/[token]/route.ts", "app/api/auth/reset/[token]/route.ts", "app/api/health/route.ts", "app/api/agent/pair/route.ts", "app/api/agent/download/route.ts", "app/api/files/route.ts"]);

describe("consignor accounts cannot reach the internal system", () => {
  it("no permission names CONSIGNOR, and canUser refuses a consignor even with granted extras", () => {
    for (const [perm, roles] of Object.entries(PERMISSIONS)) expect(roles as readonly string[], perm).not.toContain("CONSIGNOR");
    for (const perm of Object.keys(PERMISSIONS)) expect(canUser({ role: "CONSIGNOR", extraPermissions: Object.keys(PERMISSIONS) }, perm as keyof typeof PERMISSIONS)).toBe(false);
  });

  it("every internal API route authenticates through the guarded helpers", () => {
    const internal = routes.filter((f) => !rel(f).startsWith("app/api/portal/") && !PUBLIC.has(rel(f)));
    const unguarded = internal.filter((f) => !/\bauthenticate(User)?\(/.test(read(f))).map(rel);
    expect(unguarded).toEqual([]);
    const direct = walk(root)
      .filter((f) => /resolveSessionToken\(/.test(read(f)) && !rel(f).startsWith("server/auth/"))
      .map(rel);
    expect(direct).toEqual([]);
  });

  it("portal routes use only authenticatePortal and the portal service", () => {
    const portal = routes.filter((f) => rel(f).startsWith("app/api/portal/"));
    expect(portal.length).toBeGreaterThan(5);
    for (const f of portal) {
      const src = read(f);
      expect(src, rel(f)).toMatch(/authenticatePortal\(req\)/);
      expect(src, rel(f)).not.toMatch(/authenticateUser|authenticate\(req/);
      const services = [...src.matchAll(/from "@\/server\/services\/([\w-]+)"/g)].map((m) => m[1]);
      expect(services.every((s) => s === "consignor-portal" || s === "asset-read"), rel(f)).toBe(true);
    }
  });

  it("the portal service never imports the internal list / detail services", () => {
    const src = read(path.join(root, "server/services/consignor-portal.ts"));
    for (const forbidden of ["./inventory", "./lots", "./catalogs", "./sales", "./customers", "./review-notes", "./photographer-notes", "./ai-analysis", "../ai/"]) {
      expect(src).not.toContain(`from "${forbidden}`);
    }
  });
});
