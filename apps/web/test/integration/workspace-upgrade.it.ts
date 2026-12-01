import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import type { PortalPrincipal, UserPrincipal } from "@/server/auth/principal";
import { createConsignor } from "@/server/services/consignors";
import { createItem, updateItem } from "@/server/services/inventory";
import { createCatalog } from "@/server/services/catalogs";
import { assignToCatalog } from "@/server/services/assignments";
import { addBooksToLot, mergeLots } from "@/server/services/lot-members";
import { moveLotToCatalog, updateLot } from "@/server/services/lots";
import { approveReview, startReview } from "@/server/services/item-review";
import { photoReadiness } from "@/server/services/photo-readiness";
import { acceptInvite } from "@/server/services/users";
import { createPortalInvite, listPortalAccess, selfManagedSchema, setPortalUserActive, setSelfManagedCatalog } from "@/server/services/consignor-access";
import { finalizeBook, getMyBook, listMyBooks, saveDraft, submitDraft } from "@/server/services/consignor-portal";
import { decide, listConsignorChanges } from "@/server/services/consignor-changes";
import { applyRun, restoreRun } from "@/server/services/ai-analysis";
import { requestRewrite } from "@/server/services/ai-rewrite";
import { resolveCatalogDraft } from "@/server/services/lot-draft-actions";
import { listDetailsVersions, restoreDetailsVersion } from "@/server/services/item-versions";
import { taskList, taskQuerySchema, taskSummary, visibleGroups } from "@/server/services/tasks";
import { productivityDetails, productivityReport, filterSchema } from "@/server/services/productivity";
import { CATALOG_MANAGED_MESSAGE } from "@/server/services/catalog-ownership";
import { addVerifiedPhoto, completePhotography, hasDb, makeOrg } from "./helpers";

/*
 * The seven items of the workspace upgrade, against a real database: the photography rule (approval and catalog
 * assignment), the consignor's independent management of the catalog text, the task center and the throughput report.
 */
describe.skipIf(!hasDb)("workspace upgrade (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  let catalog: { id: string };
  const q = (over: Record<string, unknown> = {}) => taskQuerySchema.parse(over);
  const book = async (consignorId: string, over: Record<string, unknown> = {}) => (await createItem(ctx.admin, { title: `ספר ${Math.random().toString(36).slice(2, 7)}`, consignorId, ...over })).item;
  const photographed = async (consignorId: string, over: Record<string, unknown> = {}) => {
    const b = await book(consignorId, over);
    await completePhotography(ctx.org.id, b.id);
    return b;
  };
  const row = (id: string) => db.inventoryItem.findUniqueOrThrow({ where: { id } });
  const approve = async (id: string, by: UserPrincipal = ctx.admin) => approveReview(by, id, { detailsVersion: (await row(id)).detailsVersion });
  const asPortal = async (userId: string): Promise<PortalPrincipal> => {
    const u = await db.user.findUniqueOrThrow({ where: { id: userId } });
    return { kind: "user", sessionId: randomUUID(), userId: u.id, organizationId: u.organizationId, name: u.name, email: u.email, role: "CONSIGNOR", consignorId: u.consignorId!, houseIds: null, extraPermissions: [] };
  };
  async function portalUser(consignorId: string, name: string) {
    const email = `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
    const { url } = await createPortalInvite(ctx.admin, consignorId, { name, email });
    return asPortal((await acceptInvite(url.split("/invite/")[1]!, "Portal-Pass-2026!")).id);
  }
  const seenOf = async (p: PortalPrincipal, id: string) => {
    const b = await getMyBook(p, id);
    return { headline: b.official.headline, description: b.official.description, format: b.official.format };
  };

  beforeAll(async () => {
    ctx = await makeOrg("upgrade");
    catalog = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `UP-${Date.now()}`, name: "קטלוג שדרוג" });
  });

  /* ───────────────────────── 3. the photography rule ───────────────────────── */

  describe("photography must be complete before approval and assignment", () => {
    let c: string;
    beforeAll(async () => {
      c = (await createConsignor(ctx.editor, { name: "מפקיד צילום" })).id;
    });

    it("an unphotographed book can be received, typed in, edited and saved - but not approved", async () => {
      const b = await book(c, { title: "ספר ללא צילום" });
      await updateItem(ctx.editor, b.id, { author: "מחבר", catalogHeadline: "כותרת", catalogDescription: "תיאור" });
      await startReview(ctx.editor, b.id);
      await expect(approve(b.id)).rejects.toThrow("לא ניתן לאשר את פרטי הספר לפני השלמת הצילום.");
      expect((await row(b.id)).reviewStatus).not.toBe("APPROVED");
    });

    it("an admin is not exempt", async () => {
      const b = await book(c);
      await expect(approve(b.id, ctx.admin)).rejects.toThrow(/לפני השלמת הצילום/);
    });

    it("status COMPLETED without a valid photo is not enough (the status alone is never trusted)", async () => {
      const b = await book(c);
      await db.inventoryItem.update({ where: { id: b.id }, data: { photoStatus: "COMPLETED" } });
      const r = await photoReadiness(b.id, db, { action: "approve" });
      expect(r).toMatchObject({ ready: false, code: "NO_VALID_PHOTO" });
      await expect(approve(b.id)).rejects.toThrow(/אין לספר תמונה תקינה/);
    });

    it("a photo whose upload is not verified, or whose processing is unfinished, blocks it", async () => {
      const b = await book(c);
      await completePhotography(ctx.org.id, b.id);
      const pending = await addVerifiedPhoto(ctx.org.id, b.id, { uploadStatus: "PENDING" });
      expect(await photoReadiness(b.id, db, { action: "approve" })).toMatchObject({ ready: false, code: "UPLOADS_PENDING" });
      await db.photoAsset.update({ where: { id: pending.id }, data: { deletedAt: new Date() } });
      const queued = await addVerifiedPhoto(ctx.org.id, b.id, { imageState: "QUEUED" });
      expect(await photoReadiness(b.id, db, { action: "approve" })).toMatchObject({ ready: false, code: "PROCESSING_PENDING" });
      await db.photoAsset.update({ where: { id: queued.id }, data: { imageState: "DONE" } });
      expect((await photoReadiness(b.id, db, { action: "approve" })).ready).toBe(true);
      await db.captureSession.create({ data: { organizationId: ctx.org.id, userId: ctx.photographer.userId, cameraKind: "WEBCAM", inventoryItemId: b.id, activeCategory: "COVER", status: "ACTIVE" } });
      expect(await photoReadiness(b.id, db, { action: "approve" })).toMatchObject({ ready: false, code: "CAPTURE_SESSION_ACTIVE" });
    });

    it("a photographed book whose details were typed by hand (no AI at all) is approved", async () => {
      const b = await photographed(c, { title: "ספר צולם והוזן ידנית" });
      await updateItem(ctx.editor, b.id, { author: "ידני", catalogHeadline: "כותרת ידנית", catalogDescription: "תיאור ידני" });
      await startReview(ctx.editor, b.id);
      await approve(b.id);
      const r = await row(b.id);
      expect(r.reviewStatus).toBe("APPROVED");
      expect(r.aiStatus).toBe("NOT_RUN");
    });

    it("assignment to a catalog: refused for an unphotographed book (single and bulk), allowed once photography is complete", async () => {
      const b = await book(c);
      await expect(assignToCatalog(ctx.editor, b.id, { catalogId: catalog.id })).rejects.toThrow("לא ניתן לשייך את הספר לקטלוג לפני השלמת הצילום.");
      await expect(assignToCatalog(ctx.admin, b.id, { catalogId: catalog.id })).rejects.toThrow(/לפני השלמת הצילום/);
      expect(await db.lotMember.count({ where: { inventoryItemId: b.id } })).toBe(0);
      await completePhotography(ctx.org.id, b.id);
      const lot = await assignToCatalog(ctx.editor, b.id, { catalogId: catalog.id });
      expect(lot.inventoryItemId).toBe(b.id);
    });

    it("a combined lot refuses an unphotographed book (add and merge)", async () => {
      const [a1, a2] = [await photographed(c), await photographed(c)];
      const l1 = await assignToCatalog(ctx.editor, a1.id, { catalogId: catalog.id });
      const l2 = await assignToCatalog(ctx.editor, a2.id, { catalogId: catalog.id });
      await mergeLots(ctx.editor, { catalogId: catalog.id, lotIds: [l1.id, l2.id], keepLotId: l1.id, keepPrice: true });
      const raw = await book(c);
      await expect(addBooksToLot(ctx.editor, l1.id, { itemIds: [raw.id] })).rejects.toThrow(/לוט משולב לפני השלמת הצילום/);
      await completePhotography(ctx.org.id, raw.id);
      await addBooksToLot(ctx.editor, l1.id, { itemIds: [raw.id] });
      expect(await db.lotMember.count({ where: { lotId: l1.id, removedAt: null } })).toBe(3);
    });

    it("moving a lot to another catalog is an assignment too", async () => {
      const b = await photographed(c);
      const lot = await assignToCatalog(ctx.editor, b.id, { catalogId: catalog.id });
      const other = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `UP2-${Date.now()}`, name: "יעד" });
      await db.inventoryItem.update({ where: { id: b.id }, data: { photoStatus: "NEEDS_RESHOOT" } });
      await expect(moveLotToCatalog(ctx.editor, lot.id, other.id)).rejects.toThrow(/לפני השלמת הצילום/);
    });

    it("the lists and pickers carry the reason, so the choice can be disabled", async () => {
      const { listInventory } = await import("@/server/services/inventory");
      const raw = await book(c, { title: "מסומן ברשימה" });
      const list = await listInventory(ctx.editor, { q: "מסומן ברשימה" });
      expect(list.items.find((i) => i.id === raw.id)?.photoGate).toContain("לא ניתן לשייך את הספר לקטלוג לפני השלמת הצילום.");
    });
  });

  /* ───────────────────────── 4. consignor manages the catalog content ───────────────────────── */

  describe("ניהול עצמאי של תוכן קטלוגי", () => {
    let cid: string;
    let portal: PortalPrincipal;
    let other: PortalPrincipal;
    let otherCid: string;

    beforeAll(async () => {
      cid = (await createConsignor(ctx.editor, { name: "מפקיד עצמאי" })).id;
      otherCid = (await createConsignor(ctx.editor, { name: "מפקיד אחר" })).id;
    });

    it("the setting is off by default; nobody but an ADMIN can see or change it; it needs an ACTIVE account (an invitation is not one)", async () => {
      expect((await db.consignor.findUniqueOrThrow({ where: { id: cid } })).selfManagedCatalog).toBe(false);
      // no account yet: the setting is not even offered, and it cannot be switched on
      expect((await listPortalAccess(ctx.admin, cid)).selfManaged).toBeNull();
      await expect(setSelfManagedCatalog(ctx.admin, cid, { enabled: true })).rejects.toThrow(/אין למפקיד חשבון פעיל/);
      // an invitation that was not accepted is still not an account
      const email = `inv-${Date.now()}@example.test`;
      await createPortalInvite(ctx.admin, cid, { name: "מוזמן", email });
      await expect(setSelfManagedCatalog(ctx.admin, cid, { enabled: true })).rejects.toThrow(/אין למפקיד חשבון פעיל/);
      portal = await portalUser(cid, "owner");
      other = await portalUser(otherCid, "stranger");
      // only the system admin: an editor (even with every grantable permission) is refused
      const editorWithGrants = { ...ctx.editor, extraPermissions: ["item.review.approve", "pick.release.unpaid", "shipment.partial"] } as UserPrincipal;
      await expect(setSelfManagedCatalog(editorWithGrants, cid, { enabled: true })).rejects.toThrow();
      await expect(setSelfManagedCatalog(ctx.photographer, cid, { enabled: true })).rejects.toThrow();
      expect((await listPortalAccess(ctx.admin, cid)).selfManaged).toMatchObject({ enabled: false, activeAccounts: 1 });
      expect(selfManagedSchema.safeParse({ enabled: "yes" }).success).toBe(false);
    });

    it("switching it on and off is logged with who and when", async () => {
      await setSelfManagedCatalog(ctx.admin, cid, { enabled: true });
      await setSelfManagedCatalog(ctx.admin, cid, { enabled: false });
      await setSelfManagedCatalog(ctx.admin, cid, { enabled: true });
      const log = await db.auditLog.findMany({ where: { entityId: cid, action: { startsWith: "consignor.self_managed" } }, orderBy: { createdAt: "asc" } });
      expect(log.map((l) => l.action)).toEqual(["consignor.self_managed_enabled", "consignor.self_managed_disabled", "consignor.self_managed_enabled"]);
      expect(log.every((l) => l.userId === ctx.admin.userId)).toBe(true);
      const c = await db.consignor.findUniqueOrThrow({ where: { id: cid } });
      expect(c.selfManagedCatalog).toBe(true);
      expect(c.selfManagedChangedById).toBe(ctx.admin.userId);
    });

    it("staff cannot change the headline / description by any path; an admin can; other fields stay open", async () => {
      const b = await photographed(cid, { catalogHeadline: "כותרת קיימת", catalogDescription: "תיאור קיים" });
      // the full edit window / autosave / quick edit / API: all are updateItem
      await expect(updateItem(ctx.editor, b.id, { catalogHeadline: "כותרת של עובד" })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      await expect(updateItem(ctx.editor, b.id, { catalogDescription: "תיאור של עובד" })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      await expect(updateItem(ctx.editor, b.id, { textFormat: { catalogDescription: [{ t: "תיאור קיים", b: true }] } })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      // an unchanged value in a full form is not an edit of the text
      await updateItem(ctx.editor, b.id, { catalogHeadline: "כותרת קיימת", author: "מחבר חדש", conditionNotes: "מצב טוב" });
      expect((await row(b.id)).author).toBe("מחבר חדש");
      expect((await row(b.id)).catalogHeadline).toBe("כותרת קיימת");
      // an admin may
      await updateItem(ctx.admin, b.id, { catalogHeadline: "כותרת של אדמין" });
      expect((await row(b.id)).catalogHeadline).toBe("כותרת של אדמין");
    });

    it("AI, restore and version paths are closed to staff too (the first automatic analysis is not)", async () => {
      const b = await photographed(cid, { catalogHeadline: "ה", catalogDescription: "ד" });
      const fake = randomUUID();
      await expect(requestRewrite(ctx.editor, b.id, { mode: "patch", additions: "מידע חדש", requestKey: randomUUID() })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      // apply / undo: the guard answers before anything else is looked at for an existing run
      const run = await db.inventoryAnalysis.create({ data: { organizationId: ctx.org.id, inventoryItemId: b.id, kind: "catalog_ai", status: "COMPLETED", provider: "fake", model: "fake", requestKey: randomUUID(), result: {}, snapshot: { values: {} }, applied: { written: {} }, createdById: ctx.editor.userId } });
      await expect(restoreRun(ctx.editor, run.id)).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      const run2 = await db.inventoryAnalysis.create({ data: { organizationId: ctx.org.id, inventoryItemId: b.id, kind: "catalog_ai", status: "COMPLETED", provider: "fake", model: "fake", requestKey: randomUUID(), result: { fields: {}, catalog: {} } as never, createdById: ctx.editor.userId } });
      await expect(applyRun(ctx.editor, run2.id, {})).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      void fake;
      // restoring an older version that carries a different text
      await updateItem(ctx.admin, b.id, { catalogHeadline: "ו2" });
      const versions = await listDetailsVersions(ctx.editor, b.id);
      const older = versions.versions.find((v) => v.values.catalogHeadline === "ה")!;
      await expect(restoreDetailsVersion(ctx.editor, b.id, older.id, { detailsVersion: versions.detailsVersion })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
    });

    it("a lot's own text (ordinary and combined) and the draft actions are protected; photography, price notes and the like are not", async () => {
      const b = await photographed(cid, { catalogHeadline: "כותרת", catalogDescription: "תיאור" });
      const lot = await assignToCatalog(ctx.admin, b.id, { catalogId: catalog.id });
      await expect(updateLot(ctx.editor, lot.id, { description: "נוסח לוט של עובד" })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      await expect(updateLot(ctx.editor, lot.id, { shortDescription: "כותרת לוט של עובד" })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      await expect(resolveCatalogDraft(ctx.editor, lot.id, { direction: "lot_to_book", expectedItemVersion: 0, expectedLotVersion: 0 })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      // not text: the internal notes of the lot remain editable by the editor
      await updateLot(ctx.editor, lot.id, { internalNotes: "הערה פנימית" });
      await updateLot(ctx.admin, lot.id, { description: "אדמין רשאי" });
      // a combined lot of the same consignor: its shared text is read-only for the staff too
      const b2 = await photographed(cid);
      const lot2 = await assignToCatalog(ctx.admin, b2.id, { catalogId: catalog.id });
      const merged = await mergeLots(ctx.admin, { catalogId: catalog.id, lotIds: [lot.id, lot2.id], keepLotId: lot.id, keepPrice: true });
      await expect(updateLot(ctx.editor, merged.lotId, { description: "תיאור משותף של עובד" })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      await expect(mergeLots(ctx.editor, { catalogId: catalog.id, lotIds: [lot.id], keepLotId: lot.id, title: "כותרת" } as never)).rejects.toThrow();
    });

    it("an editor cannot approve a consignor's proposal that rewrites the text, nor give the final approval of a managed book", async () => {
      // a request sent before the setting was on (decide)
      const other2 = await createConsignor(ctx.editor, { name: "מפקיד זמני" });
      const p = await portalUser(other2.id, "temp");
      const b = await photographed(other2.id, { catalogHeadline: "ישן", catalogDescription: "תיאור ישן" });
      const saved = await saveDraft(p, b.id, { headline: "חדש", description: "תיאור ישן", format: null, revision: null, seen: await seenOf(p, b.id) });
      await submitDraft(p, b.id, { revision: saved.revision });
      await setSelfManagedCatalog(ctx.admin, other2.id, { enabled: true });
      const req = (await listConsignorChanges(ctx.editor, { status: "open", page: 1 })).rows.find((r) => r.item.id === b.id)!;
      await expect(decide({ ...ctx.editor, extraPermissions: ["item.review.approve"] } as UserPrincipal, req.id, { expectedDetailsVersion: (await row(b.id)).detailsVersion, headline: { action: "approve" } })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      // submitting for approval is closed to the consignor in this mode
      const b3 = await photographed(other2.id, { catalogHeadline: "ק", catalogDescription: "ת" });
      const d3 = await saveDraft(p, b3.id, { headline: "ק2", description: "ת", format: null, revision: null, seen: await seenOf(p, b3.id) });
      await expect(submitDraft(p, b3.id, { revision: d3.revision })).rejects.toThrow(/מנוהל באופן עצמאי/);
      // the staff's approval of the details of a managed book
      const b2 = await photographed(other2.id, { catalogHeadline: "ה", catalogDescription: "ד" });
      await expect(approve(b2.id, { ...ctx.editor, extraPermissions: ["item.review.approve"] } as UserPrincipal)).rejects.toThrow("אישור התוכן הקטלוגי של ספר זה מנוהל על ידי המפקיד.");
      await approve(b2.id, ctx.admin); // a system admin may
    });

    it("save as draft never touches the official text or an existing approval", async () => {
      const b = await photographed(cid, { catalogHeadline: "רשמי", catalogDescription: "תיאור רשמי" });
      await approve(b.id);
      const before = await row(b.id);
      const saved = await saveDraft(portal, b.id, { headline: "טיוטה", description: "תיאור טיוטה", format: null, revision: null, seen: await seenOf(portal, b.id) });
      const after = await row(b.id);
      expect(after.catalogHeadline).toBe("רשמי");
      expect(after.catalogDescription).toBe("תיאור רשמי");
      expect(after.reviewStatus).toBe("APPROVED");
      expect(after.detailsVersion).toBe(before.detailsVersion);
      const view = await getMyBook(portal, b.id);
      expect(view.selfManaged).toBe(true);
      expect(view.approval).toMatchObject({ approved: true, draftPending: true });
      expect(saved.revision).toBe(1);
    });

    it("final approval: updates the official text, approves in the consignor's name, makes a version, syncs the ordinary lot, no request", async () => {
      const b = await photographed(cid, { catalogHeadline: "מה שה-AI כתב", catalogDescription: "תיאור AI" });
      const lot = await assignToCatalog(ctx.admin, b.id, { catalogId: catalog.id });
      const draft = await saveDraft(portal, b.id, { headline: "כותרת המפקיד", description: "תיאור המפקיד", format: [{ t: "תיאור ", }, { t: "המפקיד", b: true }], revision: null, seen: await seenOf(portal, b.id) });
      const res = await finalizeBook(portal, b.id, { headline: "כותרת המפקיד", description: "תיאור המפקיד", format: [{ t: "תיאור " }, { t: "המפקיד", b: true }], revision: draft.revision, seen: await seenOf(portal, b.id) });
      const r = await row(b.id);
      expect(r.catalogHeadline).toBe("כותרת המפקיד");
      expect(r.catalogDescription).toBe("תיאור המפקיד");
      expect(r.reviewStatus).toBe("APPROVED");
      expect(r.approvedById).toBe(portal.userId);
      expect(r.approvedVersion).toBe(r.detailsVersion);
      expect(res.detailsVersion).toBe(r.detailsVersion);
      // the history holds the edit and the approval
      const versions = await listDetailsVersions(ctx.admin, b.id);
      expect(versions.versions[0]!.kind).toBe("APPROVED");
      expect(versions.versions[0]!.userName).toBe("owner");
      expect(versions.versions.some((v) => v.kind === "EDIT" && v.source === "consignor")).toBe(true);
      // the ordinary lot follows by the usual rule
      const l = await db.lot.findUniqueOrThrow({ where: { id: lot.id } });
      expect(l.shortDescription).toBe("כותרת המפקיד");
      // no request was created, the draft is gone, the audit says who
      expect(await db.consignorChangeRequest.count({ where: { inventoryItemId: b.id } })).toBe(0);
      expect(await db.consignorEditDraft.count({ where: { inventoryItemId: b.id } })).toBe(0);
      expect(await db.auditLog.count({ where: { inventoryItemId: b.id, action: "item_review.approved_by_consignor", userId: portal.userId } })).toBe(1);
      // the book now shows as approved by the consignor (internal state)
      expect((await db.user.findUniqueOrThrow({ where: { id: r.approvedById! } })).role).toBe("CONSIGNOR");
    });

    it("the consignor can approve the AI's text without changing a word", async () => {
      const b = await photographed(cid, { catalogHeadline: "כותרת AI", catalogDescription: "תיאור AI" });
      await db.inventoryItem.update({ where: { id: b.id }, data: { reviewStatus: "PENDING_REVIEW" } });
      const before = await row(b.id);
      await finalizeBook(portal, b.id, { headline: "כותרת AI", description: "תיאור AI", format: null, revision: null, seen: await seenOf(portal, b.id) });
      const r = await row(b.id);
      expect(r.reviewStatus).toBe("APPROVED");
      expect(r.catalogHeadline).toBe("כותרת AI");
      expect(r.detailsVersion).toBe(before.detailsVersion);
      expect(r.approvedVersion).toBe(before.detailsVersion);
    });

    it("an approved book re-edited and approved again keeps both versions in the history", async () => {
      const b = await photographed(cid, { catalogHeadline: "א", catalogDescription: "ב" });
      await finalizeBook(portal, b.id, { headline: "א", description: "ב", format: null, revision: null, seen: await seenOf(portal, b.id) });
      const d = await saveDraft(portal, b.id, { headline: "א2", description: "ב2", format: null, revision: null, seen: await seenOf(portal, b.id) });
      // the approval stays valid and the official text is the approved one until the draft is approved
      expect((await row(b.id)).reviewStatus).toBe("APPROVED");
      expect((await row(b.id)).catalogHeadline).toBe("א");
      await finalizeBook(portal, b.id, { headline: "א2", description: "ב2", format: null, revision: d.revision, seen: await seenOf(portal, b.id) });
      const versions = (await listDetailsVersions(ctx.admin, b.id)).versions;
      expect(versions.filter((v) => v.kind === "APPROVED")).toHaveLength(2);
      expect(versions.filter((v) => v.kind === "APPROVED").map((v) => v.values.catalogHeadline).sort()).toEqual(["א", "א2"]);
    });

    it("refuses: another consignor's book, the setting off, photography not complete, AI active, a stale draft, an official text that changed", async () => {
      const b = await photographed(cid, { catalogHeadline: "ר", catalogDescription: "ת" });
      const text = { headline: "ח", description: "ת2", format: null, revision: null as number | null };
      // another consignor's account cannot approve this book
      await expect(finalizeBook(other, b.id, { ...text, seen: { headline: "ר", description: "ת", format: null } })).rejects.toThrow(/הספר לא נמצא/);
      // photography re-opened
      await db.inventoryItem.update({ where: { id: b.id }, data: { photoStatus: "NEEDS_RESHOOT" } });
      await expect(finalizeBook(portal, b.id, { ...text, seen: await seenOf(portal, b.id) })).rejects.toThrow("לא ניתן לאשר את פרטי הספר לפני השלמת הצילום.");
      await db.inventoryItem.update({ where: { id: b.id }, data: { photoStatus: "COMPLETED" } });
      // an AI action is running
      await db.inventoryItem.update({ where: { id: b.id }, data: { aiStatus: "RUNNING" } });
      await expect(finalizeBook(portal, b.id, { ...text, seen: await seenOf(portal, b.id) })).rejects.toThrow(/פעולת AI/);
      await db.inventoryItem.update({ where: { id: b.id }, data: { aiStatus: "NOT_RUN" } });
      // the official text changed since the page was loaded
      const stale = await seenOf(portal, b.id);
      await updateItem(ctx.admin, b.id, { catalogHeadline: "אדמין שינה" });
      await expect(finalizeBook(portal, b.id, { ...text, seen: stale })).rejects.toMatchObject({ details: expect.objectContaining({ code: "OFFICIAL_CHANGED" }) });
      // a draft saved in another window
      await saveDraft(portal, b.id, { headline: "טיוטה", description: "ת", format: null, revision: null, seen: await seenOf(portal, b.id) });
      await expect(finalizeBook(portal, b.id, { ...text, revision: null, seen: await seenOf(portal, b.id) })).rejects.toMatchObject({ details: expect.objectContaining({ code: "STALE_DRAFT" }) });
      // the setting off
      await setSelfManagedCatalog(ctx.admin, cid, { enabled: false });
      const g = await getMyBook(portal, b.id);
      await expect(finalizeBook(portal, b.id, { headline: "ח", description: "ת", format: null, revision: g.draft!.revision, seen: await seenOf(portal, b.id) })).rejects.toThrow(/אינו מופעל/);
      await setSelfManagedCatalog(ctx.admin, cid, { enabled: true });
    });

    it("an admin's edit while the consignor works is a conflict that must be seen before it is overwritten", async () => {
      const b = await photographed(cid, { catalogHeadline: "מקור", catalogDescription: "תיאור מקור" });
      const d = await saveDraft(portal, b.id, { headline: "של המפקיד", description: "תיאור של המפקיד", format: null, revision: null, seen: await seenOf(portal, b.id) });
      await updateItem(ctx.admin, b.id, { catalogHeadline: "אדמין עדכן", catalogDescription: "תיאור אדמין" });
      const view = await getMyBook(portal, b.id);
      expect(view.draft?.officialChanged).toBe(true);
      const input = { headline: "של המפקיד", description: "תיאור של המפקיד", format: null, revision: d.revision, seen: await seenOf(portal, b.id) };
      await expect(finalizeBook(portal, b.id, input)).rejects.toMatchObject({ details: expect.objectContaining({ code: "OFFICIAL_CHANGED_SINCE_DRAFT" }) });
      // after looking at it, the consignor overwrites knowingly
      await finalizeBook(portal, b.id, { ...input, overrideOfficial: true });
      expect((await row(b.id)).catalogHeadline).toBe("של המפקיד");
    });

    it("another consignor sees nothing of these books, and the list says the mode", async () => {
      const mine = await listMyBooks(portal, {});
      expect(mine.selfManaged).toBe(true);
      expect(mine.books.length).toBeGreaterThan(3);
      const theirs = await listMyBooks(other, {});
      expect(theirs.books.map((x) => x.id).some((id) => mine.books.some((m) => m.id === id))).toBe(false);
    });

    it("an open proposal of the same book is withdrawn by the consignor's final approval", async () => {
      const c2 = (await createConsignor(ctx.editor, { name: "מפקיד הצעה פתוחה" })).id;
      const p = await portalUser(c2, "open");
      const b = await photographed(c2, { catalogHeadline: "א", catalogDescription: "ב" });
      const d = await saveDraft(p, b.id, { headline: "ג", description: "ב", format: null, revision: null, seen: await seenOf(p, b.id) });
      await submitDraft(p, b.id, { revision: d.revision });
      await setSelfManagedCatalog(ctx.admin, c2, { enabled: true });
      await finalizeBook(p, b.id, { headline: "ד", description: "ב", format: null, revision: null, seen: await seenOf(p, b.id) });
      const req = await db.consignorChangeRequest.findFirstOrThrow({ where: { inventoryItemId: b.id } });
      expect(req.status).toBe("CANCELLED");
      expect((await row(b.id)).catalogHeadline).toBe("ד");
    });

    it("disabling the last active account switches the restriction off and logs it", async () => {
      const c3 = (await createConsignor(ctx.editor, { name: "מפקיד חשבון אחרון" })).id;
      const a = await portalUser(c3, "one");
      const a2 = await portalUser(c3, "two");
      await setSelfManagedCatalog(ctx.admin, c3, { enabled: true });
      const b = await photographed(c3, { catalogHeadline: "כ", catalogDescription: "ת" });
      await setPortalUserActive(ctx.admin, c3, a.userId, false);
      // one active account is left: still managed
      await expect(updateItem(ctx.editor, b.id, { catalogHeadline: "עובד" })).rejects.toThrow(CATALOG_MANAGED_MESSAGE);
      await setPortalUserActive(ctx.admin, c3, a2.userId, false);
      const c = await db.consignor.findUniqueOrThrow({ where: { id: c3 } });
      expect(c.selfManagedCatalog).toBe(false);
      const log = await db.auditLog.findMany({ where: { entityId: c3, action: "consignor.self_managed_disabled" } });
      expect(log).toHaveLength(1);
      expect(log[0]!.data).toMatchObject({ automatic: true });
      // the staff can edit again
      await updateItem(ctx.editor, b.id, { catalogHeadline: "עובד רשאי שוב" });
      expect((await row(b.id)).catalogHeadline).toBe("עובד רשאי שוב");
    });
  });

  /* ───────────────────────── 6. the task center ───────────────────────── */

  describe("מרכז משימות", () => {
    it("groups are decided by what the person may do", () => {
      const keys = (u: UserPrincipal) => visibleGroups(u).map((g) => g.key);
      expect(keys(ctx.photographer)).toEqual(expect.arrayContaining(["photo_waiting", "photo_in_progress", "photo_completion", "photo_reshoot"]));
      expect(keys(ctx.photographer)).not.toContain("in_review");
      expect(keys(ctx.photographer)).not.toContain("pick_waiting");
      expect(keys(ctx.warehouse)).toEqual(["pick_waiting", "pack_ship_waiting"]);
      expect(keys(ctx.editor)).toEqual(expect.arrayContaining(["edit_waiting", "in_review", "open_notes", "consignor_submitted", "consignor_in_review"]));
      expect(keys(ctx.editor)).not.toContain("self_managed_waiting");
      expect(keys(ctx.editor)).not.toContain("approve_waiting"); // needs the final-approval permission
      expect(keys({ ...ctx.editor, extraPermissions: ["item.review.approve"] } as UserPrincipal)).toContain("approve_waiting");
      expect(keys(ctx.admin).length).toBe(16);
      expect(keys(ctx.viewer)).toEqual([]);
    });

    it("counts are real, a book can be in two groups, and a managed book is never an editing task for the staff", async () => {
      const c = (await createConsignor(ctx.editor, { name: "מפקיד משימות" })).id;
      const p = await portalUser(c, "tasks");
      await setSelfManagedCatalog(ctx.admin, c, { enabled: true });
      const waiting = await book(c, { title: "ממתין לצילום" });
      const reshoot = await book(c, { title: "צילום חוזר" });
      await db.inventoryItem.update({ where: { id: reshoot.id }, data: { photoStatus: "NEEDS_RESHOOT" } });
      const managed = await photographed(c, { title: "בניהול המפקיד" });
      await db.inventoryItem.update({ where: { id: managed.id }, data: { reviewStatus: "IN_REVIEW" } });
      const normalC = (await createConsignor(ctx.editor, { name: "מפקיד רגיל" })).id;
      const normal = await photographed(normalC, { title: "רגיל בבדיקה" });
      await db.inventoryItem.update({ where: { id: normal.id }, data: { reviewStatus: "IN_REVIEW" } });
      await db.itemReviewNote.create({ data: { organizationId: ctx.org.id, inventoryItemId: normal.id, text: "לבדוק חתימה", createdById: ctx.editor.userId } });

      const sum = new Map((await taskSummary(ctx.admin, q({ consignorId: c }))).map((g) => [g.key, g]));
      expect(sum.get("photo_waiting")!.count).toBe(1);
      expect(sum.get("photo_reshoot")!.count).toBe(1);
      // in_review and the notes group both contain the ordinary book; the managed book is in neither (it is the consignor's)
      const inReview = await taskList(ctx.admin, q({ group: "in_review" }));
      expect(inReview!.rows.map((r) => r.id)).toContain(normal.id);
      expect(inReview!.rows.map((r) => r.id)).not.toContain(managed.id);
      const notes = await taskList(ctx.admin, q({ group: "open_notes" }));
      expect(notes!.rows.map((r) => r.id)).toContain(normal.id);
      // "ממתינים לאישור עצמאי של המפקיד" lists the managed book
      const self = await taskList(ctx.admin, q({ group: "self_managed_waiting", consignorId: c }));
      expect(self!.rows.map((r) => r.id)).toEqual([managed.id]);
      expect(self!.total).toBe(1);
      // filtered by consignor
      const byConsignor = await taskList(ctx.admin, q({ group: "photo_waiting", consignorId: c }));
      expect(byConsignor!.rows.map((r) => r.id)).toEqual([waiting.id]);
      void p;
    });

    it("a person never gets a group they may not see, nor rows of it", async () => {
      expect(await taskList(ctx.photographer, q({ group: "in_review" }))).toBeNull();
      expect(await taskList(ctx.viewer, q({ group: "photo_waiting" }))).toBeNull();
      expect((await taskSummary(ctx.warehouse, q())).map((g) => g.key)).toEqual(["pick_waiting", "pack_ship_waiting"]);
    });

    it("waiting time comes from the history, oldest first, and long waits are flagged", async () => {
      const c = (await createConsignor(ctx.editor, { name: "מפקיד המתנה" })).id;
      const old = await book(c, { title: "ממתין ימים" });
      const fresh = await book(c, { title: "ממתין זה עתה" });
      await db.inventoryItem.update({ where: { id: old.id }, data: { receivedAt: new Date(Date.now() - 10 * 86_400_000) } });
      const list = await taskList(ctx.photographer, q({ group: "photo_waiting", consignorId: c }));
      expect(list!.rows.map((r) => r.id)).toEqual([old.id, fresh.id]);
      expect(list!.rows[0]!.long).toBe(true);
      expect(list!.rows[1]!.long).toBe(false);
      expect(list!.rows[0]!.waitingHours!).toBeGreaterThan(200);
      expect(list!.rows[0]!.action?.href).toBe(`/capture/${old.id}`);
    });
  });

  /* ───────────────────────── 7. throughput ───────────────────────── */

  describe("תפוקת עובדים", () => {
    const f = (over: Record<string, unknown> = {}) => filterSchema.parse({ preset: "today", ...over });

    it("is for the system admin only", async () => {
      await expect(productivityReport(ctx.editor, f())).rejects.toThrow();
      await expect(productivityReport({ ...ctx.editor, extraPermissions: ["audit.view"] } as never, f())).rejects.toThrow();
      await expect(productivityDetails(ctx.photographer, f(), "edited", null)).rejects.toThrow();
      expect((await productivityReport(ctx.admin, f())).users.length).toBeGreaterThan(0);
    });

    it("operations and books are apart: twenty autosaves are twenty operations and one book; AI additions, restores and consignors are not the employee's edits", async () => {
      const c = (await createConsignor(ctx.editor, { name: "מפקיד תפוקה" })).id;
      const b = await photographed(c, { title: "ספר תפוקה" });
      for (let i = 0; i < 20; i++) await updateItem(ctx.editor, b.id, { conditionNotes: `מצב ${i}` });
      // an AI addition applied by the person, and a restore, are not manual edits
      await updateItem(ctx.editor, b.id, { bibliographicNotes: "מידע מ-AI" }, { source: "ai" });
      const rep = await productivityReport(ctx.admin, f());
      const editor = rep.users.find((u) => u.id === ctx.editor.userId)!;
      expect(editor.cells.edited!.ops).toBeGreaterThanOrEqual(20);
      const books = new Set<string>();
      const detail = await productivityDetails(ctx.admin, f(), "edited", ctx.editor.userId);
      for (const r of detail.rows) if (r.itemId) books.add(r.itemId);
      const mine = detail.rows.filter((r) => r.itemId === b.id);
      expect(mine.length).toBe(20);
      expect(editor.cells.edited!.books).toBeLessThan(editor.cells.edited!.ops);
      // the same figure of the book, not twenty books
      expect(books.has(b.id)).toBe(true);
    });

    it("the first approval of a book is apart from the later ones; the consignor's approval is not an employee's; AI is the system's", async () => {
      const c = (await createConsignor(ctx.editor, { name: "מפקיד אישורים" })).id;
      const b = await photographed(c, { title: "אושר כמה פעמים", catalogHeadline: "א", catalogDescription: "ב" });
      await startReview(ctx.editor, b.id);
      await approve(b.id, ctx.admin);
      await updateItem(ctx.editor, b.id, { author: "שינוי" });
      await approve(b.id, ctx.admin);
      const rep = await productivityReport(ctx.admin, f());
      const a = rep.users.find((u) => u.id === ctx.admin.userId)!.cells.approved!;
      expect(a.ops).toBeGreaterThanOrEqual(2);
      expect(a.repeat).toBeGreaterThanOrEqual(1);
      expect(a.books).toBeLessThan(a.ops + 1);
      expect(rep.users.some((u) => u.role === "CONSIGNOR")).toBe(false);
      // an AI run is logged for the system, never as an employee's work
      await db.auditLog.create({ data: { organizationId: ctx.org.id, userId: ctx.editor.userId, action: "ai.completed", entityType: "inventory", inventoryItemId: b.id, data: { auto: true } } });
      const rep2 = await productivityReport(ctx.admin, f());
      expect(rep2.system.aiCompleted).toBeGreaterThanOrEqual(1);
      expect(rep2.users.find((u) => u.id === ctx.editor.userId)!.cells.edited?.ops).toBe(rep.users.find((u) => u.id === ctx.editor.userId)!.cells.edited?.ops);
    });

    it("photos: counted per photographer, with the deleted ones marked", async () => {
      const c = (await createConsignor(ctx.editor, { name: "מפקיד צילום תפוקה" })).id;
      const b = await book(c, { title: "צולם בתפוקה" });
      const a1 = await addVerifiedPhoto(ctx.org.id, b.id);
      const a2 = await addVerifiedPhoto(ctx.org.id, b.id);
      await db.photoAsset.updateMany({ where: { id: { in: [a1.id, a2.id] } }, data: { createdById: ctx.photographer.userId } });
      await db.photoAsset.update({ where: { id: a2.id }, data: { deletedAt: new Date() } });
      const rep = await productivityReport(ctx.admin, f({ userId: ctx.photographer.userId }));
      const photos = rep.users[0]!.cells.photos!;
      expect(photos.books).toBe(2);
      expect(photos.cancelled).toBe(1);
      expect(rep.users[0]!.cells.photographed!.books).toBeGreaterThanOrEqual(1);
    });

    it("a figure with no data at all is 'not available', never zero; the period is Israel's day; comparison is the previous period", async () => {
      const rep = await productivityReport(ctx.admin, f({ compare: true, metric: "picked" }));
      // nobody ever picked in this fresh organization: no record exists, so the number is unknown
      expect(rep.unavailable).toContain("picked");
      expect(rep.previous).not.toBeNull();
      // one day is drawn by the hour (Israel time); the previous period is the day before, hour by hour
      expect(rep.chartUnit).toBe("hour");
      expect(rep.chart).toHaveLength(24);
      expect(rep.chart.every((c) => c.previousOps === 0)).toBe(true);
      const custom = await productivityReport(ctx.admin, f({ preset: "custom", from: "2020-01-01", to: "2020-01-07" }));
      expect(custom.range.days).toBe(7);
      expect(custom.chartUnit).toBe("day");
      expect(custom.chart).toHaveLength(7);
      expect(custom.users.every((u) => u.totalOps === 0)).toBe(true);
    });
  });
});
