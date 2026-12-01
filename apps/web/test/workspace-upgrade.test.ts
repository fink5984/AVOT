import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PHOTO_GATE_MESSAGES, photoGateBlock, photoGateShortReason } from "@/lib/photo-gate";
import { IL_TZ, addDays, daysOf, israelDate, israelStartOfDay, previousRange, rangeFor, startOfMonth, startOfWeek, weekday } from "@/lib/israel-time";
import { tally, type Ev } from "@/lib/productivity-tally";
import { METRICS, metricDef } from "@/lib/productivity-metrics";
import { PERMISSIONS, GRANTABLE_PERMISSIONS, canUser } from "@/server/auth/permissions";

const src = (rel: string) => readFileSync(path.resolve(__dirname, "../src", rel), "utf8");

describe("photography rule: the sentences and the status test", () => {
  it("each action has its own clear sentence", () => {
    expect(PHOTO_GATE_MESSAGES.approve).toBe("לא ניתן לאשר את פרטי הספר לפני השלמת הצילום.");
    expect(PHOTO_GATE_MESSAGES.assign).toBe("לא ניתן לשייך את הספר לקטלוג לפני השלמת הצילום.");
    expect(PHOTO_GATE_MESSAGES.combine).toContain("לוט משולב");
    expect(PHOTO_GATE_MESSAGES.ai).toContain("ניתוח AI");
  });
  it("only COMPLETED passes; everything else says why", () => {
    expect(photoGateBlock("COMPLETED", "approve")).toBeNull();
    for (const s of ["NOT_STARTED", "IN_PROGRESS", "PENDING_REVIEW", "NEEDS_RESHOOT"]) {
      expect(photoGateBlock(s, "assign")).toContain(PHOTO_GATE_MESSAGES.assign);
      expect(photoGateShortReason(s)).toBeTruthy();
    }
  });
});

describe("Israel time (Asia/Jerusalem, with daylight saving)", () => {
  it("the zone is Israel's", () => expect(IL_TZ).toBe("Asia/Jerusalem"));
  it("a day starts at 00:00 Israeli time: 22:00 UTC the evening before in winter, 21:00 UTC in summer", () => {
    expect(israelStartOfDay("2026-12-01").toISOString()).toBe("2026-11-30T22:00:00.000Z");
    expect(israelStartOfDay("2026-07-15").toISOString()).toBe("2026-07-14T21:00:00.000Z");
  });
  it("the days the clock changes are still a full calendar day", () => {
    // DST started on Friday 27.3.2026 (02:00 -> 03:00) and ended on Sunday 25.10.2026 (02:00 -> 01:00)
    expect(israelStartOfDay("2026-03-27").toISOString()).toBe("2026-03-26T22:00:00.000Z");
    expect(israelStartOfDay("2026-03-28").toISOString()).toBe("2026-03-27T21:00:00.000Z");
    expect(israelStartOfDay("2026-10-25").toISOString()).toBe("2026-10-24T21:00:00.000Z");
    expect(israelStartOfDay("2026-10-26").toISOString()).toBe("2026-10-25T22:00:00.000Z");
  });
  it("an instant just after midnight UTC is still the previous or the same Israeli day correctly", () => {
    expect(israelDate(new Date("2026-12-01T21:59:59Z"))).toBe("2026-12-01");
    expect(israelDate(new Date("2026-12-01T22:00:00Z"))).toBe("2026-12-02");
    expect(israelDate(new Date("2026-07-14T20:59:59Z"))).toBe("2026-07-14");
    expect(israelDate(new Date("2026-07-14T21:00:00Z"))).toBe("2026-07-15");
  });
  it("the week starts on Sunday, the month on the 1st", () => {
    expect(weekday("2026-12-01")).toBe(2); // Tuesday
    expect(startOfWeek("2026-12-01")).toBe("2026-11-29");
    expect(startOfMonth("2026-12-17")).toBe("2026-12-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
  it("the default 'today' covers exactly one Israeli day, and the previous period is the day before", () => {
    const now = new Date("2026-12-01T10:00:00Z");
    const r = rangeFor("today", now);
    expect(r.fromDate).toBe("2026-12-01");
    expect(r.toDate).toBe("2026-12-01");
    expect(r.days).toBe(1);
    expect(r.to.getTime() - r.from.getTime()).toBe(24 * 3600_000);
    const p = previousRange(r);
    expect(p.fromDate).toBe("2026-11-30");
    expect(p.toDate).toBe("2026-11-30");
    expect(p.to.getTime()).toBe(r.from.getTime());
  });
  it("a custom range includes both end days; the previous one has the same length right before it", () => {
    const r = rangeFor("custom", new Date("2026-12-01T10:00:00Z"), { from: "2026-11-10", to: "2026-11-16" });
    expect(r.days).toBe(7);
    expect(daysOf(r)).toHaveLength(7);
    const p = previousRange(r);
    expect(p.fromDate).toBe("2026-11-03");
    expect(p.toDate).toBe("2026-11-09");
    // dates given in the wrong order are put right
    expect(rangeFor("custom", new Date(), { from: "2026-11-16", to: "2026-11-10" }).fromDate).toBe("2026-11-10");
  });
});

describe("throughput counting: operations and books apart", () => {
  const ev = (over: Partial<Ev>): Ev => ({ metric: "edited", userId: "u1", itemId: "b1", at: new Date(), ...over });
  it("a book autosaved twenty times is twenty operations and ONE book", () => {
    const c = tally(Array.from({ length: 20 }, () => ev({})));
    expect(c.ops).toBe(20);
    expect(c.books).toBe(1);
  });
  it("a book approved several times in the period: one book, and the repeats are separate", () => {
    const c = tally([ev({ metric: "approved" }), ev({ metric: "approved", repeat: true }), ev({ metric: "approved", repeat: true }), ev({ metric: "approved", itemId: "b2" })]);
    expect(c.ops).toBe(4);
    expect(c.books).toBe(2);
    expect(c.repeat).toBe(2);
  });
  it("several events of one request or note are one operation", () => {
    const c = tally([ev({ metric: "consignor_fixes", key: "r1" }), ev({ metric: "consignor_fixes", key: "r1" }), ev({ metric: "consignor_fixes", key: "r2", itemId: "b2" })]);
    expect(c.ops).toBe(2);
    expect(c.books).toBe(2);
  });
  it("photos: the headline is the number of photos, and the deleted ones are marked", () => {
    const c = tally([ev({ metric: "photos" }), ev({ metric: "photos" }), ev({ metric: "photos", cancelled: true })]);
    expect(c.books).toBe(3);
    expect(c.cancelled).toBe(1);
  });
  it("every metric of the spec exists, once", () => {
    expect(METRICS.map((m) => m.id)).toEqual(["received", "photographed", "photos", "photo_finished", "edited", "reviewed", "approved", "consignor_fixes", "notes", "stored", "transferred", "picked", "packed_shipped"]);
    expect(new Set(METRICS.map((m) => m.id)).size).toBe(METRICS.length);
    expect(metricDef("edited")?.hint).toContain("שמירות אוטומטיות");
  });
});

describe("permissions of the new features", () => {
  it("the 'ניהול עצמאי' setting can be granted to nobody: it lives in the ADMIN-only portal permission, which is not grantable", () => {
    expect(PERMISSIONS["consignorPortal.manage"]).toEqual(["ADMIN"]);
    expect((GRANTABLE_PERMISSIONS as readonly string[]).includes("consignorPortal.manage")).toBe(false);
    // even an individual grant (extraPermissions) of it works for no staff member in the permission check of the route's role list
    expect(canUser({ role: "EDITOR", extraPermissions: [] }, "consignorPortal.manage")).toBe(false);
  });
  it("the service checks the ADMIN role itself, not a permission", () => {
    expect(src("server/services/consignor-access.ts")).toMatch(/if \(user\.role !== "ADMIN"\) throw forbidden\(\)/);
    expect(src("server/services/productivity.ts")).toMatch(/user\.role !== "ADMIN"/);
  });
  it("the throughput screen and its APIs are admin only", () => {
    for (const f of ["app/api/productivity/route.ts", "app/api/productivity/details/route.ts", "app/api/productivity/export/route.ts"]) expect(src(f)).toContain("assertAdmin(user)");
    expect(src("app/(app)/productivity/page.tsx")).toContain('requirePageUser("audit.view")');
    expect(PERMISSIONS["audit.view"]).toEqual(["ADMIN"]);
  });
});

describe("the consignor's catalog content cannot be changed around the guard", () => {
  /** every service that writes the catalog headline / description (or applies / undoes an AI result that does) asks the guard first */
  const guarded: [string, RegExp][] = [
    ["server/services/inventory.ts", /assertBookCatalogEditable\(user, id\)/],
    ["server/services/lots.ts", /assertLotCatalogEditable\(user, lotId\)/],
    ["server/services/lot-draft-actions.ts", /assertLotCatalogEditable\(user, lotId\)/],
    ["server/services/lot-ai.ts", /assertLotCatalogEditable\(user, lotId\)/],
    ["server/services/ai-rewrite.ts", /assertBookCatalogEditable\(user, itemId\)/],
    ["server/services/ai-analysis.ts", /assertBookCatalogEditable\(user, run\.inventoryItemId\)/],
    ["server/services/consignor-changes.ts", /assertBookCatalogEditable\(user, req\.inventoryItemId\)/],
    ["server/services/item-review.ts", /assertBookApprovalAllowed\(user, itemId, tx\)/],
  ];
  it.each(guarded)("%s asks the guard", (file, re) => {
    expect(src(file)).toMatch(re);
  });
  it("a re-analysis that replaces the content is guarded; the first analysis never is", () => {
    const s = src("server/services/ai-analysis.ts");
    expect(s).toMatch(/isReanalysis && !input\.compareOnly && !auto\) await assertBookCatalogEditable/);
  });
  it("the guard exempts only an ADMIN, and the consignor's own approval goes through its dedicated module", () => {
    const g = src("server/services/catalog-ownership.ts");
    expect(g).toMatch(/user\.role === "ADMIN"\) return/);
    expect(src("server/services/consignor-self-approval.ts")).toContain("selfApprove");
    expect(src("server/services/inventory.ts")).toMatch(/touchesCatalog && !opts\.selfApprove/);
  });
  it("the portal's final approval has its own route and checks the setting inside the transaction", () => {
    expect(src("app/api/portal/books/[id]/approve/route.ts")).toContain("authenticatePortal(req)");
    expect(src("server/services/consignor-self-approval.ts")).toMatch(/isConsignorManaged\(p\.organizationId, p\.consignorId, tx\)/);
  });
  it("the photography rule is checked in the transaction by every approval and assignment path", () => {
    expect(src("server/services/item-review.ts")).toMatch(/assertPhotosReady\(itemId, tx, \{ action: "approve" \}\)/);
    expect(src("server/services/item-review.ts")).toMatch(/assertPhotosReady\(item\.id, tx, \{ action: "approve" \}\)/);
    expect(src("server/services/assignments.ts")).toMatch(/assertPhotosReady\(itemId, tx, \{ action: "assign" \}\)/);
    expect(src("server/services/lot-members.ts")).toMatch(/assertAllPhotosReady\(.*action: "combine"/s);
  });
});
