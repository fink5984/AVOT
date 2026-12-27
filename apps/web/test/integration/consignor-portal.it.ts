import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { canUser } from "@/server/auth/permissions";
import type { PortalPrincipal, UserPrincipal } from "@/server/auth/principal";
import { createConsignor } from "@/server/services/consignors";
import { createItem, updateItem } from "@/server/services/inventory";
import { createCatalog } from "@/server/services/catalogs";
import { assignToCatalog, setLotCommercialStatus } from "@/server/services/assignments";
import { mergeLots } from "@/server/services/lot-members";
import { updateLot } from "@/server/services/lots";
import { lotPriceHistory, setStartingPrice } from "@/server/services/lot-pricing";
import { unlockPublishedLot } from "@/server/services/publish-lock";
import { hashPassword } from "@/server/auth/password";
import { israelToday } from "@/server/services/consignor-sale-state";
import { approveReview } from "@/server/services/item-review";
import { acceptInvite, updateUser } from "@/server/services/users";
import { createPortalInvite, listPortalAccess, renewPortalInvite, resetPortalUser, setPortalInviteReadOnly, setPortalUserActive, setPortalUserReadOnly, setSelfManagedCatalog } from "@/server/services/consignor-access";
import { approveBook, cancelRequest, changeOwnPassword, discardDraft, getMyBook, saveBookText, setMyPrice, portalStamp, listMyBooks, ownPhoto, saveDraft, submitDraft } from "@/server/services/consignor-portal";
import { consignorStamp, decide, itemConsignorChanges, listConsignorChanges, openChangeRequests, startHandling } from "@/server/services/consignor-changes";
import { createReadyItem, hasDb, makeOrg } from "./helpers";

/*
 * Consignor portal, end to end on the services (real database): access, isolation, drafts, submission, review,
 * approval / partial / edit / reject, conflicts, approved books, lot synchronisation, history.
 */
describe.skipIf(!hasDb)("consignor portal (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  let mine: string;
  let other: string;
  let portal: PortalPrincipal;
  let portal2: PortalPrincipal;
  let otherPortal: PortalPrincipal;
  let approver: UserPrincipal;

  const tokenOf = (url: string) => url.split("/invite/")[1]!;
  const asPortal = async (userId: string): Promise<PortalPrincipal> => {
    const u = await db.user.findUniqueOrThrow({ where: { id: userId } });
    return { kind: "user", sessionId: randomUUID(), userId: u.id, organizationId: u.organizationId, name: u.name, email: u.email, role: "CONSIGNOR", consignorId: u.consignorId!, portalReadOnly: u.portalReadOnly, houseIds: null, extraPermissions: [] };
  };
  async function invitePortalUser(consignorId: string, name: string) {
    const email = `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
    const { url } = await createPortalInvite(ctx.admin, consignorId, { name, email });
    const user = await acceptInvite(tokenOf(url), "Portal-Pass-2026!");
    return asPortal(user.id);
  }
  const book = async (consignorId: string, over: Record<string, unknown> = {}) =>
    (await createReadyItem(ctx.editor, { title: `ספר ${Math.random().toString(36).slice(2, 7)}`, consignorId, catalogHeadline: "ספר נועם אלימלך - דפוס ישן", catalogDescription: "עותק של הספר, דפוס לבוב. בעמוד השער מופיע רישום בעלות.", ...over })).item;
  const seenOf = async (itemId: string) => {
    const b = await getMyBook(portal, itemId);
    return { headline: b.official.headline, description: b.official.description, format: b.official.format };
  };
  async function draftAndSubmit(p: PortalPrincipal, itemId: string, text: { headline?: string | null; description?: string | null; format?: { t: string; b?: true }[] | null }) {
    const b = await getMyBook(p, itemId);
    const seen = { headline: b.official.headline, description: b.official.description, format: b.official.format };
    const saved = await saveDraft(p, itemId, { headline: text.headline !== undefined ? text.headline : b.official.headline, description: text.description !== undefined ? text.description : b.official.description, format: text.format ?? null, revision: b.draft?.revision ?? null, seen: b.draft ? undefined : seen });
    return submitDraft(p, itemId, { revision: saved.revision });
  }
  const version = async (id: string) => (await db.inventoryItem.findUniqueOrThrow({ where: { id }, select: { detailsVersion: true } })).detailsVersion;

  beforeAll(async () => {
    ctx = await makeOrg("portal");
    mine = (await createConsignor(ctx.editor, { name: "מפקיד הפורטל" })).id;
    other = (await createConsignor(ctx.editor, { name: "מפקיד אחר" })).id;
    portal = await invitePortalUser(mine, "consignor");
    portal2 = await invitePortalUser(mine, "assistant");
    otherPortal = await invitePortalUser(other, "stranger");
    // an editor who was granted the final approval of book details
    approver = { ...ctx.editor, extraPermissions: ["item.review.approve"] } as UserPrincipal;
  });

  /* ───────────── access & permissions ───────────── */

  it("an invitation creates a CONSIGNOR account bound to the consignor (by id, never by email); the admin sees it", async () => {
    const u = await db.user.findUniqueOrThrow({ where: { id: portal.userId } });
    expect(u.role).toBe("CONSIGNOR");
    expect(u.consignorId).toBe(mine);
    const access = await listPortalAccess(ctx.admin, mine);
    expect(access.users.map((x) => x.id).sort()).toEqual([portal.userId, portal2.userId].sort());
    // only admins manage portal access
    await expect(listPortalAccess(ctx.editor, mine)).rejects.toThrow();
  });

  it("the database refuses a consignor account without a consignor, and staff with one", async () => {
    await expect(db.user.create({ data: { organizationId: ctx.org.id, email: `x-${Date.now()}@example.test`, name: "x", role: "CONSIGNOR" } })).rejects.toThrow();
    await expect(db.user.create({ data: { organizationId: ctx.org.id, email: `y-${Date.now()}@example.test`, name: "y", role: "EDITOR", consignorId: mine } })).rejects.toThrow();
  });

  it("a consignor account holds no internal permission, even one granted by mistake; staff management cannot convert it", async () => {
    const withExtra = { ...portal, extraPermissions: ["item.review.approve"] };
    for (const perm of ["inventory.view", "catalog.view", "ai.analyze", "consignorChange.decide", "consignorChange.view", "item.review.approve", "photo.download", "sales.view", "customer.view", "warehouse.view"] as const) {
      expect(canUser(withExtra, perm)).toBe(false);
    }
    await expect(updateUser(ctx.admin, portal.userId, { name: "x" })).rejects.toThrow(/כרטיס המפקיד/);
    // a consignor can neither decide nor read the editors' view
    const item = await book(mine);
    await draftAndSubmit(portal, item.id, { headline: "כותרת של המפקיד" });
    const req = await db.consignorChangeRequest.findFirstOrThrow({ where: { inventoryItemId: item.id } });
    await expect(decide(portal, req.id, { expectedDetailsVersion: 0, headline: { action: "approve" } })).rejects.toThrow();
    await expect(startHandling(portal, req.id)).rejects.toThrow();
    await expect(itemConsignorChanges(portal, item.id)).rejects.toThrow();
    // a viewer may look, not decide
    await expect(itemConsignorChanges(ctx.viewer, item.id)).resolves.not.toBeNull();
    await expect(decide(ctx.viewer, req.id, { expectedDetailsVersion: 0, headline: { action: "approve" } })).rejects.toThrow();
  });

  it("isolation: a consignor sees only their own books and photos; another consignor's book is 'not found'", async () => {
    const a = await book(mine, { title: "ספר שלי לבידוד" });
    const b = await book(other, { title: "ספר זר לבידוד" });
    const photo = await db.photoAsset.create({
      data: { organizationId: ctx.org.id, inventoryItemId: b.id, category: "COVER", captureId: randomUUID(), source: "SIMULATOR", sequence: 1, sortOrder: 1, capturedAt: new Date(), thumbKey: "it/x.webp" },
    });
    const minePhoto = await db.photoAsset.create({
      data: { organizationId: ctx.org.id, inventoryItemId: a.id, category: "COVER", captureId: randomUUID(), source: "SIMULATOR", sequence: 1, sortOrder: 1, capturedAt: new Date(), thumbKey: "it/y.webp" },
    });
    const list = await listMyBooks(portal, { q: "לבידוד" });
    expect(list.books.map((x) => x.id)).toEqual([a.id]);
    expect(Object.keys(list.books[0]!).sort()).toEqual(["approved", "author", "decidedAt", "headline", "id", "inventoryNumber", "rotation", "sale", "state", "thumbUrl", "title"]);
    await expect(getMyBook(portal, b.id)).rejects.toThrow(/לא נמצא/);
    await expect(saveDraft(portal, b.id, { headline: "x", revision: null })).rejects.toThrow(/לא נמצא/);
    await expect(ownPhoto(portal, photo.id)).rejects.toThrow(/לא נמצא/);
    await expect(ownPhoto(portal, minePhoto.id)).resolves.toBe(minePhoto.id);
    // the book page exposes no internal data
    const page = await getMyBook(portal, a.id);
    const json = JSON.stringify(page);
    for (const leak of ["internalNotes", "photographerNotes", "startingPrice", "consignorId", "aiStatus", "currentLocation", "reviewStatus"]) expect(json).not.toContain(leak);
    // two accounts of the same consignor see the same books
    expect((await listMyBooks(portal2, { q: "לבידוד" })).books.map((x) => x.id)).toEqual([a.id]);
    expect((await listMyBooks(otherPortal, { q: "לבידוד" })).books.map((x) => x.id)).toEqual([b.id]);
  });

  it("a book moved to another consignor disappears from the old consignor's portal at once", async () => {
    const a = await book(mine);
    await expect(getMyBook(portal, a.id)).resolves.toBeTruthy();
    await updateItem(ctx.editor, a.id, { consignorId: other });
    await expect(getMyBook(portal, a.id)).rejects.toThrow(/לא נמצא/);
    await expect(getMyBook(otherPortal, a.id)).resolves.toBeTruthy();
  });

  it("disabling ends every session; reset signs out and issues a password link; renewing an invitation kills the old link", async () => {
    const p = await invitePortalUser(mine, "temp");
    await db.session.create({ data: { userId: p.userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600_000) } });
    await setPortalUserActive(ctx.admin, mine, p.userId, false);
    expect((await db.user.findUniqueOrThrow({ where: { id: p.userId } })).status).toBe("DISABLED");
    expect(await db.session.count({ where: { userId: p.userId } })).toBe(0);
    await setPortalUserActive(ctx.admin, mine, p.userId, true);
    await db.session.create({ data: { userId: p.userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600_000) } });
    const reset = await resetPortalUser(ctx.admin, mine, p.userId);
    expect(reset.url).toContain("/reset/");
    expect(await db.session.count({ where: { userId: p.userId } })).toBe(0);
    // a pending invitation: a new link replaces the old one
    const email = `pending-${Date.now()}@example.test`;
    const first = await createPortalInvite(ctx.admin, mine, { name: "ממתין", email });
    const inv = await db.invite.findFirstOrThrow({ where: { email, revokedAt: null } });
    const second = await renewPortalInvite(ctx.admin, mine, inv.id);
    await expect(acceptInvite(tokenOf(first.url), "Portal-Pass-2026!")).rejects.toThrow();
    const u = await acceptInvite(tokenOf(second.url), "Portal-Pass-2026!");
    expect(u.consignorId).toBe(mine);
    // the password can be changed by the account itself
    const pp = await asPortal(u.id);
    await expect(changeOwnPassword(pp, { current: "wrong", next: "Another-Pass-2026!" })).rejects.toThrow(/שגויה/);
    await changeOwnPassword(pp, { current: "Portal-Pass-2026!", next: "Another-Pass-2026!" });
  });

  /* ───────────── drafts ───────────── */

  it("a draft starts from the official text, autosaves, survives leaving, and never changes the official text or its version", async () => {
    const item = await book(mine);
    const before = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    // the first save must be based on what the page showed
    await expect(saveDraft(portal, item.id, { headline: "x", revision: null, seen: { headline: "משהו אחר", description: null, format: null } })).rejects.toThrow(/עודכן/);
    const s1 = await saveDraft(portal, item.id, { headline: "ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב", description: before.catalogDescription, revision: null, seen: await seenOf(item.id) });
    const s2 = await saveDraft(portal, item.id, { headline: "ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב", description: "תיאור חדש עם הדגשה", format: [{ t: "תיאור חדש עם " }, { t: "הדגשה", b: true }], revision: s1.revision });
    expect(s2.revision).toBe(s1.revision + 1);
    // a save based on an older revision (another window / the assistant) is refused
    await expect(saveDraft(portal2, item.id, { headline: "ישן", revision: s1.revision })).rejects.toThrow(/עודכנה בינתיים/);
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.catalogHeadline).toBe(before.catalogHeadline);
    expect(after.catalogDescription).toBe(before.catalogDescription);
    expect(after.detailsVersion).toBe(before.detailsVersion);
    expect(after.reviewStatus).toBe(before.reviewStatus);
    // coming back: the same draft, bold kept, shared with the consignor's other account
    const again = await getMyBook(portal2, item.id);
    expect(again.draft!.headline).toContain("מהדורה ראשונה");
    expect(again.draft!.format).toEqual([{ t: "תיאור חדש עם " }, { t: "הדגשה", b: true }]);
    expect(again.draft!.base.headline).toBe(before.catalogHeadline);
    // discarding returns to the official text
    await discardDraft(portal, item.id);
    expect((await getMyBook(portal, item.id)).draft).toBeNull();
    // no request, no event, no audit of a "consignor edit" exists for this book
    expect(await db.consignorChangeRequest.count({ where: { inventoryItemId: item.id } })).toBe(0);
    expect(await itemConsignorChanges(ctx.editor, item.id)).toBeNull();
  });

  it("an empty submission is refused; a submitted request is locked; the consignor may withdraw it until handling starts", async () => {
    const item = await book(mine);
    const s = await saveDraft(portal, item.id, { headline: "ספר נועם אלימלך - דפוס ישן", description: "עותק של הספר, דפוס לבוב. בעמוד השער מופיע רישום בעלות.", revision: null, seen: await seenOf(item.id) });
    await expect(submitDraft(portal, item.id, { revision: s.revision })).rejects.toThrow(/לא בוצעו שינויים/);
    const s2 = await saveDraft(portal, item.id, { headline: "ספר נועם אלימלך - דפוס ישן", description: "עותק של הספר, דפוס לבוב. בעמוד השער מופיעה חתימה בכתב יד המחבר.", revision: s.revision });
    const { requestId, fields } = await submitDraft(portal, item.id, { revision: s2.revision });
    expect(fields).toEqual(["description"]);
    expect((await getMyBook(portal, item.id)).draft).toBeNull();
    await expect(saveDraft(portal, item.id, { headline: "שינוי בזמן בדיקה", revision: null, seen: await seenOf(item.id) })).rejects.toThrow(/נעולים/);
    // the editors see it (inventory list badge map, central list) - and opening it does not start handling
    expect((await openChangeRequests(ctx.org.id, [item.id])).get(item.id)).toBe(requestId);
    const view = await itemConsignorChanges(ctx.editor, item.id);
    expect(view!.open!.status).toBe("SUBMITTED");
    expect((await listConsignorChanges(ctx.editor, { status: "open", page: 1 })).rows.some((r) => r.id === requestId)).toBe(true);
    // withdraw: the text returns as an editable draft on the same base
    await cancelRequest(portal, item.id, requestId);
    const back = await getMyBook(portal, item.id);
    expect(back.draft!.description).toContain("חתימה בכתב יד המחבר");
    expect(back.draft!.base.description).toContain("רישום בעלות");
    const again = await submitDraft(portal, item.id, { revision: back.draft!.revision });
    await startHandling(ctx.editor, again.requestId);
    await expect(cancelRequest(portal, item.id, again.requestId)).rejects.toThrow(/התחיל לטפל/);
    // the cancelled request stays in the history
    const hist = await itemConsignorChanges(ctx.editor, item.id);
    expect(hist!.history.map((h) => h.status)).toContain("CANCELLED");
    expect(hist!.open!.events.map((e) => e.kind)).toEqual(["SUBMITTED", "REVIEW_STARTED"]);
  });

  /* ───────────── decisions ───────────── */

  it("full approval: new official text (bold kept), audited with who proposed and who approved; a second decision is refused", async () => {
    const item = await book(mine);
    const v0 = await version(item.id);
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב", description: "תיאור מתוקן עם הדגשה", format: [{ t: "תיאור מתוקן עם " }, { t: "הדגשה", b: true }] });
    // nothing official changed before the decision
    expect(await version(item.id)).toBe(v0);
    const r = await decide(ctx.editor, requestId, { expectedDetailsVersion: v0, headline: { action: "approve" }, description: { action: "approve" } });
    expect(r.status).toBe("APPROVED");
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.catalogHeadline).toBe("ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב");
    expect(after.catalogDescription).toBe("תיאור מתוקן עם הדגשה");
    expect((after.textFormat as { catalogDescription: unknown }).catalogDescription).toEqual([{ t: "תיאור מתוקן עם " }, { t: "הדגשה", b: true }]);
    expect(after.detailsVersion).toBe(v0 + 1);
    const req = await db.consignorChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(req.submittedById).toBe(portal.userId);
    expect(req.decidedById).toBe(ctx.editor.userId);
    expect(req.appliedDetailsVersion).toBe(after.detailsVersion);
    expect(req.baseHeadline).toBe("ספר נועם אלימלך - דפוס ישן");
    const auditRow = await db.auditLog.findFirstOrThrow({ where: { inventoryItemId: item.id, action: "inventory.updated" }, orderBy: { createdAt: "desc" } });
    expect(auditRow.data).toMatchObject({ via: "consignor", consignorRequestId: requestId });
    await expect(decide(ctx.editor, requestId, { expectedDetailsVersion: after.detailsVersion, headline: { action: "approve" }, description: { action: "approve" } })).rejects.toThrow(/כבר טופלה/);
    // the approved text is the consignor's next base; the request shows as approved in the portal
    const p = await getMyBook(portal, item.id);
    expect(p.official.headline).toContain("מהדורה ראשונה");
    expect(p.history[0]!.status).toBe("APPROVED");
    expect((await openChangeRequests(ctx.org.id, [item.id])).size).toBe(0);
  });

  it("partial approval: the headline is approved, the description rejected (with a reason)", async () => {
    const item = await book(mine);
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "כותרת חדשה", description: "תיאור שלא יתקבל" });
    const r = await decide(ctx.editor, requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" }, description: { action: "reject" }, reason: "התיאור אינו מדויק" });
    expect(r.status).toBe("PARTIALLY_APPROVED");
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.catalogHeadline).toBe("כותרת חדשה");
    expect(after.catalogDescription).toBe("עותק של הספר, דפוס לבוב. בעמוד השער מופיע רישום בעלות.");
    const p = await getMyBook(portal, item.id);
    expect(p.history[0]).toMatchObject({ status: "PARTIALLY_APPROVED", rejectionReason: "התיאור אינו מדויק", decision: { headline: "approved", description: "rejected" } });
  });

  it("editing before approval keeps all three texts: official before, the consignor's proposal, the final approved one", async () => {
    const item = await book(mine);
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "כותרת המפקיד" });
    await decide(ctx.editor, requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve", text: "כותרת המפקיד, בתיקון העורך" } });
    const req = await db.consignorChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(req.baseHeadline).toBe("ספר נועם אלימלך - דפוס ישן");
    expect(req.proposedHeadline).toBe("כותרת המפקיד");
    expect(req.finalHeadline).toBe("כותרת המפקיד, בתיקון העורך");
    expect(req.decision).toMatchObject({ fields: { headline: "edited" } });
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).catalogHeadline).toBe("כותרת המפקיד, בתיקון העורך");
  });

  it("rejection leaves the official text untouched, keeps the request, and a new draft can start", async () => {
    const item = await book(mine);
    const v = await version(item.id);
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "לא יתקבל" });
    await decide(ctx.editor, requestId, { expectedDetailsVersion: v, headline: { action: "reject" }, reason: "לא נכון" });
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.catalogHeadline).toBe("ספר נועם אלימלך - דפוס ישן");
    expect(after.detailsVersion).toBe(v);
    const req = await db.consignorChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(req).toMatchObject({ status: "REJECTED", rejectionReason: "לא נכון", decidedById: ctx.editor.userId });
    await expect(saveDraft(portal, item.id, { headline: "ניסיון שני", revision: null, seen: await seenOf(item.id) })).resolves.toBeTruthy();
    expect((await itemConsignorChanges(ctx.editor, item.id))!.history[0]!.status).toBe("REJECTED");
  });

  it("concurrent edit: an official change made while the consignor edited is a conflict, never applied unseen", async () => {
    const item = await book(mine);
    const b = await getMyBook(portal, item.id);
    const s = await saveDraft(portal, item.id, { headline: "כותרת המפקיד", description: b.official.description, revision: null, seen: { headline: b.official.headline, description: b.official.description, format: b.official.format } });
    // meanwhile an editor changes the official headline
    await updateItem(ctx.editor, item.id, { catalogHeadline: "כותרת העורך" });
    const { requestId } = await submitDraft(portal, item.id, { revision: s.revision });
    const view = await itemConsignorChanges(ctx.editor, item.id);
    expect(view!.conflict).toEqual(["headline"]);
    const v = await version(item.id);
    // a stale page cannot approve either
    await expect(decide(ctx.editor, requestId, { expectedDetailsVersion: v - 1, headline: { action: "approve" } })).rejects.toThrow(/עודכנו מאז/);
    await expect(decide(ctx.editor, requestId, { expectedDetailsVersion: v, headline: { action: "approve" } })).rejects.toThrow(/השתנה מאז/);
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).catalogHeadline).toBe("כותרת העורך");
    await decide(ctx.editor, requestId, { expectedDetailsVersion: v, headline: { action: "approve", text: "כותרת משולבת" }, resolveConflict: true });
    const req = await db.consignorChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(req).toMatchObject({ conflictResolved: true, finalHeadline: "כותרת משולבת", proposedHeadline: "כותרת המפקיד" });
  });

  /* ───────────── books that were already approved ───────────── */

  it("direct editing: the consignor's text goes straight into the book, an approved book returns to review, an editor sees who changed it, both can approve", async () => {
    const item = await book(mine);
    await approveReview(ctx.admin, item.id, { detailsVersion: await version(item.id) });
    const v0 = await version(item.id);
    // a bold-only change: no new text, but the approval is withdrawn all the same
    const bold = await saveBookText(portal, item.id, { headline: "ספר נועם אלימלך - דפוס ישן", description: "עותק של הספר, דפוס לבוב. בעמוד השער מופיע רישום בעלות.", format: [{ t: "עותק של הספר, דפוס לבוב. " }, { t: "בעמוד השער מופיע רישום בעלות.", b: true }], expectedVersion: v0 });
    expect(bold.reviewStatus).toBe("PENDING_REVIEW");
    expect(bold.returnedToReview).toBe(true);
    // a text change: the BOOK itself changes (not a draft), at a new version
    const s1 = await saveBookText(portal, item.id, { headline: "כותרת חדשה של המפקיד", description: "תיאור חדש של המפקיד", format: null, expectedVersion: bold.detailsVersion });
    expect(s1.detailsVersion).toBe(bold.detailsVersion + 1);
    const row = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(row).toMatchObject({ catalogHeadline: "כותרת חדשה של המפקיד", catalogDescription: "תיאור חדש של המפקיד", reviewStatus: "PENDING_REVIEW" });
    // everybody reads the same text: the portal, and the staff's own view with the consignor named as the editor
    expect((await getMyBook(portal2, item.id)).official.headline).toBe("כותרת חדשה של המפקיד");
    const last = await db.auditLog.findFirstOrThrow({ where: { inventoryItemId: item.id, action: "inventory.updated" }, orderBy: { createdAt: "desc" } });
    expect(last.data).toMatchObject({ via: "portal" });
    // a save over a version the consignor never saw is refused
    await expect(saveBookText(portal, item.id, { headline: "ישן", expectedVersion: s1.detailsVersion - 1 })).rejects.toThrow(/עודכנו בינתיים/);
    // another consignor's account can never write it
    await expect(saveBookText(otherPortal, item.id, { headline: "זר", expectedVersion: s1.detailsVersion })).rejects.toThrow(/לא נמצא/);
    // the consignor approves (any consignor, not only a self-managed one); the approval is theirs
    await approveBook(portal, item.id, { expectedVersion: s1.detailsVersion });
    const done = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(done).toMatchObject({ reviewStatus: "APPROVED", approvedVersion: s1.detailsVersion, approvedById: portal.userId });
    // a new change returns it to review again, and an editor can approve it back
    const s2 = await saveBookText(portal, item.id, { headline: "כותרת שנייה", description: "תיאור חדש של המפקיד", format: null, expectedVersion: s1.detailsVersion });
    expect(s2.reviewStatus).toBe("PENDING_REVIEW");
    await approveReview(ctx.admin, item.id, { detailsVersion: s2.detailsVersion });
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).reviewStatus).toBe("APPROVED");
    // approving a version that is no longer current is refused
    await expect(approveBook(portal, item.id, { expectedVersion: s1.detailsVersion })).rejects.toThrow(/עודכן בינתיים/);
  });

  it("the list can show only the books that are in a catalog now (a book taken out or not assigned is not), and a page can hold more rows", async () => {
    const inside = await book(mine, { title: "ספר בקטלוג לסינון" });
    const outside = await book(mine, { title: "ספר מחוץ לקטלוג לסינון" });
    const catalog = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `FL-${Date.now()}`, name: "קטלוג סינון" });
    await assignToCatalog(ctx.editor, inside.id, { catalogId: catalog.id });
    const all = await listMyBooks(portal, { q: "לסינון" });
    expect(all.books.map((b) => b.id).sort()).toEqual([inside.id, outside.id].sort());
    const only = await listMyBooks(portal, { q: "לסינון", inCatalog: true });
    expect(only.books.map((b) => b.id)).toEqual([inside.id]);
    expect(only.total).toBe(1);
    // another consignor's catalog books never show here
    expect((await listMyBooks(otherPortal, { q: "לסינון", inCatalog: true })).total).toBe(0);
    // rows a page: only the offered sizes
    expect((await listMyBooks(portal, { pageSize: 50 })).pages).toBeGreaterThanOrEqual(1);
    expect((await listMyBooks(portal, { pageSize: 7 })).pages).toBe((await listMyBooks(portal, {})).pages);
  });

  it("starting price: set in stock and in a catalog; locked once published or from the sale day; open again when not sold", async () => {
    const item = await book(mine);
    const priceOf = async () => (await getMyBook(portal, item.id)).price!;
    // in no catalog: kept on the book
    expect((await getMyBook(portal, item.id)).sale.kind).toBe("none");
    const stock = await setMyPrice(portal, item.id, { price: "90", expectedVersion: (await priceOf()).version });
    expect(stock.price).toBe("90.00");
    await expect(setMyPrice(portal, item.id, { price: "95", expectedVersion: 0 })).rejects.toThrow(/עודכן בינתיים/);
    // at the assignment it goes into the lot, under the consignor's name
    const catalog = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `PR-${Date.now()}`, name: "קטלוג מחיר" });
    const lot = await assignToCatalog(ctx.editor, item.id, { catalogId: catalog.id });
    expect((await lotPriceHistory(ctx.admin, lot.id))[0]).toMatchObject({ next: "90.00", byConsignor: true });
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).ownerPriceAt).toBeNull();
    expect((await getMyBook(portal, item.id)).sale).toMatchObject({ kind: "upcoming", locked: false });
    // the staff's price is seen and can be changed
    await setStartingPrice(ctx.admin, lot.id, { price: "150" });
    const seen = await priceOf();
    expect(seen).toMatchObject({ price: "150.00", editable: true, books: 1 });
    const stamp = await portalStamp(portal, item.id);
    const mine2 = await setMyPrice(portal, item.id, { price: "220", expectedVersion: seen.version });
    expect(await portalStamp(portal, item.id)).not.toBe(stamp);
    expect((await lotPriceHistory(ctx.admin, lot.id))[0]).toMatchObject({ previous: "150.00", next: "220.00", byConsignor: true });
    // a price the consignor never saw is not overwritten, and no staff name is told
    await setStartingPrice(ctx.admin, lot.id, { price: "300" });
    await expect(setMyPrice(portal, item.id, { price: "10", expectedVersion: mine2.version })).rejects.toThrow("המחיר עודכן בינתיים. רעננו את הדף ובדקו את המחיר הנוכחי.");
    await expect(setMyPrice(otherPortal, item.id, { price: "1", expectedVersion: 0 })).rejects.toThrow(/לא נמצא/);

    // published to the public: nothing of the book is the consignor's to change
    const version0 = (await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).detailsVersion;
    const locked = async () => {
      expect((await getMyBook(portal, item.id)).sale).toMatchObject({ kind: "live", locked: true });
      expect((await priceOf()).editable).toBe(false);
      await expect(setMyPrice(portal, item.id, { price: "400", expectedVersion: (await priceOf()).version })).rejects.toThrow(/פורסם לציבור/);
      await expect(saveBookText(portal, item.id, { headline: "אסור", expectedVersion: version0 })).rejects.toThrow(/פורסם לציבור/);
      await expect(approveBook(portal, item.id, { expectedVersion: version0 })).rejects.toThrow(/פורסם לציבור/);
    };
    await db.catalog.update({ where: { id: catalog.id }, data: { publishedAt: new Date() } });
    await locked();
    // the sale day itself locks it too
    await db.catalog.update({ where: { id: catalog.id }, data: { publishedAt: null, saleDate: new Date(`${israelToday()}T00:00:00Z`) } });
    await locked();
    // not sold: open again, even though the day passed
    await setLotCommercialStatus(ctx.admin, lot.id, { status: "UNSOLD" });
    expect((await getMyBook(portal, item.id)).sale).toMatchObject({ kind: "unsold", locked: false });
    const again = await setMyPrice(portal, item.id, { price: "250", expectedVersion: (await priceOf()).version });
    expect(again.price).toBe("250.00");
  });

  it("a published catalog locks the staff too (text and price), until a manager's password opens one lot for one person", async () => {
    const item = await book(mine);
    const catalog = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `PL-${Date.now()}`, name: "קטלוג מפורסם" });
    const lot = await assignToCatalog(ctx.editor, item.id, { catalogId: catalog.id });
    await setStartingPrice(ctx.editor, lot.id, { price: "10" });
    await db.catalog.update({ where: { id: catalog.id }, data: { publishedAt: new Date() } });
    for (const who of [ctx.editor, ctx.admin]) {
      await expect(setStartingPrice(who, lot.id, { price: "20" })).rejects.toThrow(/נעולים/);
      await expect(updateItem(who, item.id, { catalogHeadline: "אסור" })).rejects.toThrow(/נעולים/);
      await expect(updateItem(who, item.id, { author: "מחבר אחר" })).rejects.toThrow(/נעולים/);
      await expect(updateLot(who, lot.id, { description: "אסור" })).rejects.toThrow(/נעולים/);
      await expect(updateLot(who, lot.id, { title: "שם אחר" })).rejects.toThrow(/נעולים/);
    }
    // internal things stay open
    await updateItem(ctx.editor, item.id, { internalNotes: "הערה פנימית" });
    await expect(unlockPublishedLot(ctx.editor, lot.id, { approval: { email: ctx.admin.email, password: "wrong-password" } })).rejects.toThrow(/אימות המנהל נכשל/);
    await db.user.update({ where: { id: ctx.admin.userId }, data: { passwordHash: await hashPassword("Admin-Pass-2026!") } });
    await unlockPublishedLot(ctx.editor, lot.id, { approval: { email: (await db.user.findUniqueOrThrow({ where: { id: ctx.admin.userId } })).email, password: "Admin-Pass-2026!" } });
    await setStartingPrice(ctx.editor, lot.id, { price: "20" });
    await updateItem(ctx.editor, item.id, { catalogHeadline: "תיקון באישור מנהל" });
    // for that person only, and only for half an hour
    await expect(setStartingPrice(ctx.admin, lot.id, { price: "30" })).rejects.toThrow(/נעולים/);
    await db.lot.update({ where: { id: lot.id }, data: { unlockedUntil: new Date(Date.now() - 1000) } });
    await expect(setStartingPrice(ctx.editor, lot.id, { price: "30" })).rejects.toThrow(/נעולים/);
  });

  it("an approved book: the consignor's draft and request leave the approval alone; a final approver keeps it approved at the new version", async () => {
    const item = await book(mine);
    await approveReview(ctx.admin, item.id, { detailsVersion: await version(item.id) });
    const approved = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(approved.reviewStatus).toBe("APPROVED");
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "תיקון לספר מאושר" });
    const mid = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(mid).toMatchObject({ reviewStatus: "APPROVED", approvedVersion: approved.approvedVersion, catalogHeadline: approved.catalogHeadline });
    const r = await decide(approver, requestId, { expectedDetailsVersion: mid.detailsVersion, headline: { action: "approve" } });
    expect(r.review).toBe("kept_approved");
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after).toMatchObject({ reviewStatus: "APPROVED", approvedVersion: after.detailsVersion, approvedById: approver.userId, catalogHeadline: "תיקון לספר מאושר" });
    expect(after.detailsVersion).toBe(mid.detailsVersion + 1);
    // the previous approval is on record
    const ev = await db.inventoryStatusEvent.findFirstOrThrow({ where: { inventoryItemId: item.id, dimension: "REVIEW" }, orderBy: { createdAt: "desc" } });
    expect(ev).toMatchObject({ fromStatus: "APPROVED", toStatus: "APPROVED", refType: "consignor_change", refId: requestId });
    const reapproved = await db.auditLog.findFirstOrThrow({ where: { inventoryItemId: item.id, action: "item_review.reapproved" } });
    expect(reapproved.data).toMatchObject({ previousApprovedVersion: approved.approvedVersion, previousApprovedById: ctx.admin.userId });
  });

  it("an approved book decided by an editor WITHOUT final approval: the text changes and the approval is withdrawn (no bypass)", async () => {
    const item = await book(mine);
    await approveReview(ctx.admin, item.id, { detailsVersion: await version(item.id) });
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "תיקון בלי מאשר סופי" });
    const r = await decide(ctx.editor, requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" } });
    expect(r.review).toBe("approval_withdrawn");
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.reviewStatus).toBe("IN_REVIEW");
    expect(after.approvedVersion).toBeNull();
  });

  it("a book that was never approved does not become approved through a consignor correction", async () => {
    const item = await book(mine);
    await db.inventoryItem.update({ where: { id: item.id }, data: { reviewStatus: "PENDING_REVIEW" } });
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "תיקון לספר שלא אושר" });
    await decide(approver, requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" } });
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.reviewStatus).toBe("IN_REVIEW");
    expect(after.approvedAt).toBeNull();
  });

  /* ───────────── inventory ⇄ catalog ───────────── */

  async function inCatalog(consignorId: string, status: "DRAFT" | "ACTIVE" = "DRAFT") {
    const catalog = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `CP-${Date.now()}-${Math.floor(Math.random() * 1e5)}`, name: "קטלוג פורטל" });
    if (status !== "DRAFT") await db.catalog.update({ where: { id: catalog.id }, data: { status } });
    const item = await book(consignorId);
    const lot = await assignToCatalog(ctx.editor, item.id, { catalogId: catalog.id });
    return { catalog, item, lot };
  }

  it("an ordinary lot that shows the book's text follows the approved correction (a new lot version)", async () => {
    const { item, lot } = await inCatalog(mine);
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot.id } })).shortDescription).toBe("ספר נועם אלימלך - דפוס ישן");
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "כותרת מתוקנת לקטלוג" });
    expect((await itemConsignorChanges(ctx.editor, item.id))!.target).toMatchObject({ kind: "single", open: true, synced: true });
    await decide(ctx.editor, requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" } });
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot.id } })).shortDescription).toBe("כותרת מתוקנת לקטלוג");
  });

  it("a lot of one book is the book: a text written in the catalog is the book's, and the consignor's approved correction is in both", async () => {
    const { item, lot } = await inCatalog(mine);
    await updateLot(ctx.editor, lot.id, { shortDescription: "כותרת שנכתבה בקטלוג" });
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).catalogHeadline).toBe("כותרת שנכתבה בקטלוג");
    const r1 = await draftAndSubmit(portal, item.id, { headline: "תיקון ראשון" });
    expect((await itemConsignorChanges(ctx.editor, item.id))!.target).toMatchObject({ kind: "single", synced: true });
    await decide(ctx.editor, r1.requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" } });
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot.id } })).shortDescription).toBe("תיקון ראשון");
    const r2 = await draftAndSubmit(portal, item.id, { headline: "תיקון שני" });
    await decide(ctx.editor, r2.requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" } });
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot.id } })).shortDescription).toBe("תיקון שני");
  });

  it("a sold lot and its book are locked for good: neither the consignor nor an approval changes the text after the sale", async () => {
    const { item, lot } = await inCatalog(mine, "ACTIVE");
    // sent before the sale; once sold nothing is changed any more
    const { requestId } = await draftAndSubmit(portal, item.id, { headline: "תיקון אחרי מכירה" });
    await setLotCommercialStatus(ctx.editor, lot.id, { status: "SOLD" });
    await expect(saveBookText(portal, item.id, { headline: "אסור", expectedVersion: await version(item.id) })).rejects.toThrow(/נמכר/);
    expect((await itemConsignorChanges(ctx.editor, item.id))!.target).toMatchObject({ kind: "ended", commercialStatus: "SOLD" });
    await expect(decide(ctx.editor, requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" }, updateLotText: true })).rejects.toThrow();
    await expect(decide(ctx.editor, requestId, { expectedDetailsVersion: await version(item.id), headline: { action: "approve" } })).rejects.toThrow(/נמכר.*נעולים לגמרי/);
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).catalogHeadline).not.toBe("תיקון אחרי מכירה");
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot.id } })).shortDescription).toBe("ספר נועם אלימלך - דפוס ישן");
  });

  it("a combined lot: the consignor sees only their own book; the shared description is never overwritten", async () => {
    const catalog = await createCatalog(ctx.editor, { auctionHouseId: ctx.house.id, number: `CC-${Date.now()}`, name: "משולב" });
    const a = await book(mine, { title: "ספר א במשולב" });
    const b = await book(mine, { title: "ספר ב במשולב" });
    const la = await assignToCatalog(ctx.editor, a.id, { catalogId: catalog.id });
    const lb = await assignToCatalog(ctx.editor, b.id, { catalogId: catalog.id });
    await mergeLots(ctx.editor, { catalogId: catalog.id, lotIds: [la.id, lb.id], keepLotId: la.id, title: "אוסף" });
    await updateLot(ctx.editor, la.id, { description: "תיאור משותף של הלוט" });
    const page = await getMyBook(portal, a.id);
    expect(JSON.stringify(page)).not.toContain("ספר ב במשולב");
    expect(JSON.stringify(page)).not.toContain("תיאור משותף של הלוט");
    const { requestId } = await draftAndSubmit(portal, a.id, { description: "תיקון לספר שבלוט המשולב" });
    expect((await itemConsignorChanges(ctx.editor, a.id))!.target).toMatchObject({ kind: "combined" });
    await expect(decide(ctx.editor, requestId, { expectedDetailsVersion: await version(a.id), description: { action: "approve" }, updateLotText: true })).rejects.toThrow();
    await decide(ctx.editor, requestId, { expectedDetailsVersion: await version(a.id), description: { action: "approve" } });
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: a.id } })).catalogDescription).toBe("תיקון לספר שבלוט המשולב");
    expect((await db.lot.findUniqueOrThrow({ where: { id: la.id } })).description).toBe("תיאור משותף של הלוט");
  });

  it("the central list filters by consignor and status; existing books get no invented consignor history", async () => {
    const list = await listConsignorChanges(ctx.editor, { status: "all", consignorId: other, page: 1 });
    expect(list.rows.every((r) => r.consignor.id === other)).toBe(true);
    const approved = await listConsignorChanges(ctx.editor, { status: "APPROVED", page: 1 });
    expect(approved.rows.length).toBeGreaterThan(0);
    expect(approved.rows.every((r) => r.status === "APPROVED")).toBe(true);
    expect(approved.counts.approvedRecent).toBeGreaterThan(0);
    const untouched = await book(mine);
    expect(await db.consignorChangeRequest.count({ where: { inventoryItemId: untouched.id } })).toBe(0);
    expect(await db.consignorEditDraft.count({ where: { inventoryItemId: untouched.id } })).toBe(0);
  });

  it("an account opened for viewing only sees the books and changes nothing; the admin can switch the kind", async () => {
    const viewer = await createConsignor(ctx.editor, { name: "מפקיד לצפייה" });
    const email = `viewer-${Date.now()}@example.test`;
    const { url } = await createPortalInvite(ctx.admin, viewer.id, { name: "צופה", email, readOnly: true });
    const invited = (await listPortalAccess(ctx.admin, viewer.id)).invites[0]!;
    expect(invited.readOnly).toBe(true);
    // the link keeps the kind through a renewal, and the account that is made from it is a viewing-only one
    const renewed = await renewPortalInvite(ctx.admin, viewer.id, invited.id);
    expect(url).not.toBe(renewed.url);
    // while it waits to be accepted the kind can still be changed (the link stays the same), and the account follows the last choice
    const waiting = (await listPortalAccess(ctx.admin, viewer.id)).invites[0]!;
    await setPortalInviteReadOnly(ctx.admin, viewer.id, waiting.id, false);
    expect((await listPortalAccess(ctx.admin, viewer.id)).invites[0]!.readOnly).toBe(false);
    await setPortalInviteReadOnly(ctx.admin, viewer.id, waiting.id, true);
    const user = await acceptInvite(tokenOf(renewed.url), "Portal-Pass-2026!");
    expect(user.portalReadOnly).toBe(true);
    const ro = await asPortal(user.id);
    expect(ro.portalReadOnly).toBe(true);

    const item = await book(viewer.id);
    // it sees everything: the book, the official text, the price, the history
    const seen = await getMyBook(ro, item.id);
    expect(seen.readOnly).toBe(true);
    expect(seen.official.headline).toBe("ספר נועם אלימלך - דפוס ישן");
    expect((await listMyBooks(ro, {})).total).toBe(1);
    // and it changes nothing: every write of the portal is refused, and the book stays as it was
    const v = await version(item.id);
    const refused = /לצפייה בלבד/;
    await expect(saveBookText(ro, item.id, { headline: "שינוי", expectedVersion: v })).rejects.toThrow(refused);
    await expect(saveDraft(ro, item.id, { headline: "שינוי", description: null, format: null, revision: null, seen: { headline: seen.official.headline, description: seen.official.description, format: seen.official.format } })).rejects.toThrow(refused);
    await expect(discardDraft(ro, item.id)).rejects.toThrow(refused);
    await expect(submitDraft(ro, item.id, { revision: 1 })).rejects.toThrow(refused);
    await expect(cancelRequest(ro, item.id, randomUUID())).rejects.toThrow(refused);
    await expect(approveBook(ro, item.id, { expectedVersion: v })).rejects.toThrow(refused);
    await expect(setMyPrice(ro, item.id, { price: "90", expectedVersion: 0 })).rejects.toThrow(refused);
    expect(await version(item.id)).toBe(v);
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).ownerPriceAt).toBeNull();
    expect(await db.consignorEditDraft.count({ where: { inventoryItemId: item.id } })).toBe(0);
    // the one thing it keeps: its own password
    await changeOwnPassword(ro, { current: "Portal-Pass-2026!", next: "Another-Pass-2026!" });

    // "ניהול עצמאי" needs an account that can edit: a viewing-only one does not count
    expect((await listPortalAccess(ctx.admin, viewer.id)).selfManaged).toBeNull();
    await expect(setSelfManagedCatalog(ctx.admin, viewer.id, { enabled: true })).rejects.toThrow(/אין למפקיד חשבון פעיל/);

    // the admin gives it the right to edit: the next request is an editing one
    await setPortalUserReadOnly(ctx.admin, viewer.id, user.id, false);
    const editing = await asPortal(user.id);
    expect((await getMyBook(editing, item.id)).readOnly).toBe(false);
    const saved = await saveBookText(editing, item.id, { headline: "כותרת של המפקיד", expectedVersion: v });
    expect(saved.detailsVersion).toBeGreaterThan(v);
    await setSelfManagedCatalog(ctx.admin, viewer.id, { enabled: true });

    // and back: the last account that can edit becomes a viewing-only one, so the self-managed setting ends by itself
    await setPortalUserReadOnly(ctx.admin, viewer.id, user.id, true);
    expect((await db.consignor.findUniqueOrThrow({ where: { id: viewer.id } })).selfManagedCatalog).toBe(false);
    await expect(saveBookText(await asPortal(user.id), item.id, { headline: "שוב", expectedVersion: saved.detailsVersion })).rejects.toThrow(refused);
  });
});
