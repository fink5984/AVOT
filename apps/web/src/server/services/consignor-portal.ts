import "server-only";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { asJson } from "../json";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import type { PortalPrincipal } from "../auth/principal";
import { hashPassword, passwordProblem, verifyPassword } from "../auth/password";
import { normalizeQuery } from "@/lib/search-text";
import type { Segment } from "@/lib/rich-text";
import { photoReadiness } from "./photo-readiness";
import { isConsignorManaged } from "./catalog-ownership";
import { OPEN, assertPortalMayEdit, bookWhere, ownBook } from "./consignor-scope";
import { changedFields, formatJson, lotTargetOf, normalizeText, officialOf, readSegments, sameDescription, sameHeadline, textInputSchema, type CatalogText } from "./consignor-text";

/*
 * The consignor portal's ONLY access to data. Every function:
 *   - takes the consignor scope from the signed-in account (PortalPrincipal.consignorId, read from the database on each
 *     request), never from the browser;
 *   - re-checks on every call that the book belongs to that consignor and organization and is not being deleted
 *     (a book moved to another consignor disappears from the old one's portal at once, old links included);
 *   - returns hand-picked fields only (never an InventoryItem / Lot row): of prices only the starting price of the book's own lot; no sales, catalogs, locations,
 *     notes, AI, photographer or review notes, staff names.
 * The official text is never written here: a draft is the consignor's own row, and submitting freezes it into a request
 * that only an editor can decide (consignor-changes.ts).
 */

const PAGE_SIZE = 24;

const photoUrl = (id: string, kind: "thumb" | "preview", v: string) => `/api/portal/photos/${id}/${kind}?v=${encodeURIComponent(v)}`;

/*
 * The ONE write of the book itself that the portal reaches is the consignor's own final approval (self-managed catalog
 * content); it lives in its own narrow module and returns only a version and a date, never a book row.
 */
export { approveBook, approveBookSchema, bookPrice, myPriceSchema, setMyPrice, finalizeBook, finalizeSchema, saveBookText, saveTextSchema } from "./consignor-self-approval";
import { assertOpenForConsignor, bookPrice } from "./consignor-self-approval";
import { israelToday, saleDto, saleState } from "./consignor-sale-state";

export type PortalBookState = "none" | "draft" | "submitted" | "in_review" | "approved" | "partially_approved" | "rejected";

/** "הספרים שלי": the consignor's books, newest first, searchable by name / headline / inventory number. */
export async function listMyBooks(p: PortalPrincipal, o: { q?: string; page?: number; /** only books that are in a catalog now */ inCatalog?: boolean; /** rows a page: a list shows more than cards */ pageSize?: number }) {
  const q = normalizeQuery(o.q ?? "").slice(0, 100);
  const pageSize = [24, 50, 100].includes(o.pageSize ?? 0) ? o.pageSize! : PAGE_SIZE;
  const where = bookWhere(p, {
    ...(q
      ? {
          OR: [
            { title: { contains: q, mode: "insensitive" } },
            { catalogHeadline: { contains: q, mode: "insensitive" } },
            { inventoryNumber: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
    // in a catalog = a lot of an active assignment (not yet sold, not taken out)
    ...(o.inCatalog ? { lotMemberships: { some: { isActive: true, removedAt: null, lot: { assignmentStatus: "ACTIVE", mergedIntoLotId: null } } } } : {}),
  });
  const page = Math.max(1, Math.min(10_000, Math.floor(o.page ?? 1)));
  const [total, rows] = await Promise.all([
    db.inventoryItem.count({ where }),
    db.inventoryItem.findMany({
      where,
      orderBy: [{ receivedAt: "desc" }, { serial: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        inventoryNumber: true,
        title: true,
        author: true,
        catalogHeadline: true,
        commercialStatus: true,
        assets: { where: { deletedAt: null, thumbKey: { not: null } }, orderBy: [{ isPrimary: "desc" }, { category: "asc" }, { sortOrder: "asc" }], take: 1, select: { id: true, rotation: true, updatedAt: true } },
      },
    }),
  ]);
  const ids = rows.map((r) => r.id);
  const [selfManaged, approvedRows] = await Promise.all([
    isConsignorManaged(p.organizationId, p.consignorId),
    db.inventoryItem.findMany({ where: { id: { in: ids }, reviewStatus: "APPROVED" }, select: { id: true } }),
  ]);
  const approvedIds = new Set(approvedRows.map((r) => r.id));
  const sales = new Map(await Promise.all(rows.map(async (r) => [r.id, saleDto(await saleState(p.organizationId, r))] as const)));
  const [drafts, requests] = await Promise.all([
    db.consignorEditDraft.findMany({ where: { inventoryItemId: { in: ids }, consignorId: p.consignorId }, select: { inventoryItemId: true, updatedAt: true } }),
    db.consignorChangeRequest.findMany({
      where: { inventoryItemId: { in: ids }, consignorId: p.consignorId, status: { not: "CANCELLED" } },
      orderBy: { submittedAt: "desc" },
      select: { inventoryItemId: true, status: true, submittedAt: true, decidedAt: true },
    }),
  ]);
  const draftOf = new Map(drafts.map((d) => [d.inventoryItemId, d]));
  const latest = new Map<string, (typeof requests)[number]>();
  for (const r of requests) if (!latest.has(r.inventoryItemId)) latest.set(r.inventoryItemId, r);
  return {
    total,
    page,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    /** "ניהול עצמאי": the consignor edits and approves the text alone (no request to the staff) */
    selfManaged,
    /** a viewing-only account */
    readOnly: !!p.portalReadOnly,
    books: rows.map((r) => {
      const req = latest.get(r.id);
      const open = req && (OPEN as readonly string[]).includes(req.status);
      const state: PortalBookState = open ? (req!.status === "SUBMITTED" ? "submitted" : "in_review") : draftOf.has(r.id) ? "draft" : req ? (req.status.toLowerCase() as PortalBookState) : "none";
      const a = r.assets[0];
      return {
        id: r.id,
        inventoryNumber: r.inventoryNumber,
        title: r.title,
        author: r.author,
        headline: r.catalogHeadline,
        thumbUrl: a ? photoUrl(a.id, "thumb", a.updatedAt.toISOString()) : null,
        rotation: a?.rotation ?? 0,
        state,
        /** the details are approved (by the consignor, or by the staff) */
        approved: approvedIds.has(r.id),
        /** in which catalog the book is (or was, unsold / sold) */
        sale: sales.get(r.id)!,
        /** when the last decision was made (approved / rejected) */
        decidedAt: !open && req?.decidedAt ? req.decidedAt.toISOString() : null,
      };
    }),
  };
}
export type PortalBookRow = Awaited<ReturnType<typeof listMyBooks>>["books"][number];

const textDto = (t: CatalogText) => ({ headline: t.headline, description: t.description, format: t.format });

/** One book for the portal's book page. */
export async function getMyBook(p: PortalPrincipal, itemId: string) {
  const item = await ownBook(p, itemId);
  const [assets, draft, requests] = await Promise.all([
    db.photoAsset.findMany({
      where: { inventoryItemId: item.id, deletedAt: null, thumbKey: { not: null } },
      orderBy: [{ isPrimary: "desc" }, { category: "asc" }, { sortOrder: "asc" }],
      select: { id: true, rotation: true, updatedAt: true, previewKey: true },
    }),
    db.consignorEditDraft.findUnique({ where: { inventoryItemId_consignorId: { inventoryItemId: item.id, consignorId: p.consignorId } } }),
    db.consignorChangeRequest.findMany({ where: { inventoryItemId: item.id, consignorId: p.consignorId }, orderBy: { submittedAt: "desc" }, take: 20 }),
  ]);
  const official = officialOf(item);
  const [selfManaged, gate] = await Promise.all([isConsignorManaged(p.organizationId, p.consignorId), photoReadiness(item.id, db, { action: "approve" })]);
  const open = requests.find((r) => (OPEN as readonly string[]).includes(r.status)) ?? null;
  const draftText: CatalogText | null = draft ? { headline: draft.headline, description: draft.description, format: readSegments(draft.format) } : null;
  const draftBase: CatalogText | null = draft ? { headline: draft.baseHeadline, description: draft.baseDescription, format: readSegments(draft.baseFormat) } : null;
  return {
    book: {
      id: item.id,
      inventoryNumber: item.inventoryNumber,
      title: item.title,
      byline: [item.author, item.printPlace, item.printYear].filter(Boolean).join(" · ") || null,
    },
    photos: assets.map((a) => ({ id: a.id, rotation: a.rotation, thumbUrl: photoUrl(a.id, "thumb", a.updatedAt.toISOString()), previewUrl: photoUrl(a.id, a.previewKey ? "preview" : "thumb", a.updatedAt.toISOString()) })),
    /** a viewing-only account: the page shows the official text and the history, and nothing to change */
    readOnly: !!p.portalReadOnly,
    /** in which catalog the book is, and whether it is locked (from the sale day, or sold) */
    sale: saleDto(await saleState(p.organizationId, item)),
    /** the starting price (of the lot, or asked for while in stock); null = a lot shared with others */
    price: await bookPrice(p, item.id),
    official: textDto(official),
    officialVersion: item.detailsVersion,
    /** "ניהול עצמאי של תוכן קטלוגי": the page offers "שמירה כטיוטה" and "אישור סופי" instead of "שליחה לאישור" */
    selfManaged,
    /** the approval of the details: shown as a plain state (never who from the staff approved) */
    approval: {
      approved: item.reviewStatus === "APPROVED",
      approvedAt: item.reviewStatus === "APPROVED" ? (item.approvedAt?.toISOString() ?? null) : null,
      /** a draft exists that is not the official text yet: the book is approved, but not this text */
      draftPending: !!draftText && changedFields(official, draftText).length > 0,
    },
    /** why the final approval is not possible now (photography not complete); null = it is */
    approveBlock: gate.reason,
    aiBusy: item.aiStatus === "QUEUED" || item.aiStatus === "RUNNING",
    draft: draft
      ? {
          ...textDto({ headline: draft.headline, description: draft.description, format: readSegments(draft.format) }),
          revision: draft.revision,
          updatedAt: draft.updatedAt.toISOString(),
          base: textDto(draftBase!),
          /** the official text changed since this draft was started (the reviewer will see both) */
          officialChanged: !(sameHeadline(draftBase!.headline, official.headline) && sameDescription(draftBase!, official)),
        }
      : null,
    open: open
      ? {
          id: open.id,
          status: open.status as "SUBMITTED" | "IN_REVIEW",
          submittedAt: open.submittedAt.toISOString(),
          changedFields: open.changedFields,
          proposed: textDto({ headline: open.proposedHeadline, description: open.proposedDescription, format: readSegments(open.proposedFormat) }),
          base: textDto({ headline: open.baseHeadline, description: open.baseDescription, format: readSegments(open.baseFormat) }),
        }
      : null,
    history: requests
      .filter((r) => r !== open)
      .map((r) => ({
        id: r.id,
        status: r.status,
        submittedAt: r.submittedAt.toISOString(),
        decidedAt: (r.decidedAt ?? r.cancelledAt)?.toISOString() ?? null,
        changedFields: r.changedFields,
        /** per field: approved / edited (approved after an editor's correction) / rejected */
        decision: ((r.decision as { fields?: Record<string, string> } | null)?.fields ?? null) as Record<string, string> | null,
        rejectionReason: r.rejectionReason,
      })),
  };
}
export type PortalBook = Awaited<ReturnType<typeof getMyBook>>;

/**
 * The cheap value the portal polls (see PortalLive): everything an editor can change about the consignor's book - the
 * official text (version), the approval, the request and its status, the photos, an AI run. The consignor's OWN draft is not
 * in it (their own autosave must never reload their page). One book, or (no itemId) all of the consignor's books.
 */
export async function portalStamp(p: PortalPrincipal, itemId?: string) {
  if (itemId) await ownBook(p, itemId);
  const items = bookWhere(p, itemId ? { id: itemId } : {});
  const [it, ph, rq, dr] = await Promise.all([
    db.inventoryItem.aggregate({ where: items, _count: { _all: true }, _max: { updatedAt: true, detailsVersion: true } }),
    db.photoAsset.aggregate({ where: { organizationId: p.organizationId, deletedAt: null, item: items }, _count: { _all: true }, _max: { updatedAt: true } }),
    db.consignorChangeRequest.aggregate({ where: { organizationId: p.organizationId, consignorId: p.consignorId, ...(itemId ? { inventoryItemId: itemId } : {}) }, _count: { _all: true }, _max: { updatedAt: true } }),
    // the list shows "טיוטה": a draft that appears / disappears counts, its text does not
    itemId ? Promise.resolve(0) : db.consignorEditDraft.count({ where: { organizationId: p.organizationId, consignorId: p.consignorId } }),
  ]);
  // a starting price the staff set or changed
  const prices = await db.lot.findMany({ where: { organizationId: p.organizationId, members: { some: { removedAt: null, item: items } } }, orderBy: { id: "asc" }, select: { priceVersion: true, commercialStatus: true, assignmentStatus: true, catalog: { select: { saleDate: true, status: true, updatedAt: true } } } });
  const reviews = await db.inventoryItem.groupBy({ by: ["reviewStatus"], where: items, _count: { _all: true } });
  return [it._count._all, it._max.updatedAt?.getTime(), it._max.detailsVersion, reviews.map((r) => `${r.reviewStatus}${r._count._all}`).sort().join(","), ph._count._all, ph._max.updatedAt?.getTime(), rq._count._all, rq._max.updatedAt?.getTime(), dr, israelToday(), ...prices.map((l) => `${l.priceVersion}${l.commercialStatus}${l.assignmentStatus}${l.catalog.status}${l.catalog.saleDate?.getTime() ?? ""}${l.catalog.updatedAt.getTime()}`)].join("|");
}

export const saveDraftSchema = textInputSchema.extend({
  /** the draft revision this save is based on; null = the first save (no draft yet) */
  revision: z.number().int().min(1).nullable(),
  /** first save only: the official text the page was showing, so a draft is never based on text the consignor did not see */
  seen: z.object({ headline: z.string().nullable(), description: z.string().nullable(), format: z.array(z.any()).nullable() }).optional(),
});

/** Autosave of the draft. Never touches the official text or the approval, never creates a request. */
export async function saveDraft(p: PortalPrincipal, itemId: string, input: z.infer<typeof saveDraftSchema>) {
  assertPortalMayEdit(p);
  const text = normalizeText(input);
  return db.$transaction(async (tx) => {
    const item = await ownBook(p, itemId, tx, true);
    await assertOpenForConsignor(p, item, tx);
    const open = await tx.consignorChangeRequest.findFirst({ where: { inventoryItemId: item.id, status: { in: [...OPEN] } }, select: { id: true } });
    if (open) throw new AppError("CONFLICT", "השינויים נשלחו לאישור ונעולים לעריכה. אפשר לבטל את השליחה כל עוד העורך לא התחיל לטפל בה.", { code: "LOCKED" });
    const draft = await tx.consignorEditDraft.findUnique({ where: { inventoryItemId_consignorId: { inventoryItemId: item.id, consignorId: p.consignorId } } });
    if (draft) {
      if (input.revision !== draft.revision) throw new AppError("CONFLICT", "הטיוטה עודכנה בינתיים בחלון אחר או על ידי משתמש אחר של המפקיד. רעננו את הדף כדי לראות את הנוסח העדכני.", { code: "STALE_DRAFT" });
      const u = await tx.consignorEditDraft.update({
        where: { id: draft.id },
        data: { headline: text.headline, description: text.description, format: formatJson(text.format) ?? Prisma.DbNull, revision: { increment: 1 }, updatedById: p.userId },
      });
      return { revision: u.revision, updatedAt: u.updatedAt.toISOString() };
    }
    if (input.revision !== null) throw new AppError("CONFLICT", "הטיוטה כבר נשלחה או בוטלה בינתיים. רעננו את הדף.", { code: "STALE_DRAFT" });
    // the first save starts the draft from the CURRENT official text, which must be the text the page showed
    const official = officialOf(item);
    const seen = input.seen ? { headline: input.seen.headline, description: input.seen.description, format: readSegments(input.seen.format) } : null;
    if (!seen || !sameHeadline(seen.headline, official.headline) || !sameDescription(seen, official)) {
      throw new AppError("CONFLICT", "הנוסח הרשמי של הספר עודכן בזמן שעבדתם. רעננו את הדף כדי להתחיל מהנוסח העדכני.", { code: "OFFICIAL_CHANGED" });
    }
    const created = await tx.consignorEditDraft.create({
      data: {
        organizationId: p.organizationId,
        inventoryItemId: item.id,
        consignorId: p.consignorId,
        baseDetailsVersion: item.detailsVersion,
        baseHeadline: official.headline,
        baseDescription: official.description,
        baseFormat: formatJson(official.format) ?? Prisma.DbNull,
        headline: text.headline,
        description: text.description,
        format: formatJson(text.format) ?? Prisma.DbNull,
        createdById: p.userId,
        updatedById: p.userId,
      },
    });
    return { revision: created.revision, updatedAt: created.updatedAt.toISOString() };
  });
}

/** "חזרה לנוסח הרשמי": throws the draft away (nothing was ever sent, so nothing else is affected). */
export async function discardDraft(p: PortalPrincipal, itemId: string) {
  assertPortalMayEdit(p);
  await db.$transaction(async (tx) => {
    const item = await ownBook(p, itemId, tx, true);
    await tx.consignorEditDraft.deleteMany({ where: { inventoryItemId: item.id, consignorId: p.consignorId } });
  });
}

/** "שליחת השינויים לאישור": freezes the draft into a request. Refused when nothing really changed. */
export async function submitDraft(p: PortalPrincipal, itemId: string, input: { revision: number }) {
  assertPortalMayEdit(p);
  const result = await db.$transaction(async (tx) => {
    const item = await ownBook(p, itemId, tx, true);
    const draft = await tx.consignorEditDraft.findUnique({ where: { inventoryItemId_consignorId: { inventoryItemId: item.id, consignorId: p.consignorId } } });
    if (!draft) throw new AppError("VALIDATION", "אין טיוטה לשליחה: עדיין לא בוצעו שינויים בספר הזה.");
    if (draft.revision !== input.revision) throw new AppError("CONFLICT", "הטיוטה עודכנה בינתיים. רעננו את הדף ובדקו את הנוסח לפני השליחה.", { code: "STALE_DRAFT" });
    if (await isConsignorManaged(p.organizationId, p.consignorId, tx)) {
      throw new AppError("CONFLICT", "התוכן הקטלוגי שלכם מנוהל באופן עצמאי: אין שליחה לאישור של צוות אבות. אפשר לשמור כטיוטה או לאשר סופית.", { code: "SELF_MANAGED" });
    }
    const open = await tx.consignorChangeRequest.findFirst({ where: { inventoryItemId: item.id, status: { in: [...OPEN] } }, select: { id: true } });
    if (open) throw new AppError("CONFLICT", "כבר נשלחה בקשה לספר הזה והיא ממתינה לטיפול.", { code: "LOCKED" });
    const base: CatalogText = { headline: draft.baseHeadline, description: draft.baseDescription, format: readSegments(draft.baseFormat) };
    const proposed: CatalogText = { headline: draft.headline, description: draft.description, format: readSegments(draft.format) };
    const fields = changedFields(base, proposed);
    if (!fields.length) throw new AppError("VALIDATION", "לא בוצעו שינויים לעומת הנוסח הרשמי, ולכן אין מה לשלוח.", { code: "NO_CHANGES" });
    const target = await lotTargetOf(item.id, item, tx);
    const req = await tx.consignorChangeRequest.create({
      data: {
        organizationId: p.organizationId,
        inventoryItemId: item.id,
        consignorId: p.consignorId,
        submittedById: p.userId,
        baseDetailsVersion: draft.baseDetailsVersion,
        baseHeadline: base.headline,
        baseDescription: base.description,
        baseFormat: formatJson(base.format) ?? Prisma.DbNull,
        proposedHeadline: proposed.headline,
        proposedDescription: proposed.description,
        proposedFormat: formatJson(proposed.format) ?? Prisma.DbNull,
        changedFields: fields,
        context: target.kind === "none" ? { lot: null } : { lot: { id: target.lotId, kind: target.kind, lotNumber: target.lotNumber, catalogId: target.catalogId, commercialStatus: target.commercialStatus, ...(target.kind === "ended" ? { open: false } : { open: target.open, synced: target.synced }) } },
      },
    });
    await tx.consignorEditDraft.delete({ where: { id: draft.id } });
    await tx.consignorChangeEvent.create({ data: { organizationId: p.organizationId, requestId: req.id, kind: "SUBMITTED", userId: p.userId, data: { fields } } });
    await audit(p, { action: "consignor_change.submitted", entityType: "inventory", entityId: item.id, inventoryItemId: item.id, data: { requestId: req.id, fields } }, tx);
    return { requestId: req.id, fields };
  });
  return result;
}

/** The consignor withdraws a request nobody started handling; its text goes back into an editable draft (same base). */
export async function cancelRequest(p: PortalPrincipal, itemId: string, requestId: string) {
  assertPortalMayEdit(p);
  await db.$transaction(async (tx) => {
    const item = await ownBook(p, itemId, tx, true);
    const req = await tx.consignorChangeRequest.findFirst({ where: { id: requestId, inventoryItemId: item.id, consignorId: p.consignorId, organizationId: p.organizationId } });
    if (!req) throw notFound("הבקשה");
    const done = await tx.consignorChangeRequest.updateMany({ where: { id: req.id, status: "SUBMITTED" }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: p.userId } });
    if (done.count !== 1) throw new AppError("CONFLICT", req.status === "IN_REVIEW" ? "העורך כבר התחיל לטפל בבקשה, ולכן אי אפשר לבטל אותה." : "הבקשה כבר טופלה.", { code: "NOT_CANCELLABLE" });
    await tx.consignorEditDraft.deleteMany({ where: { inventoryItemId: item.id, consignorId: p.consignorId } });
    await tx.consignorEditDraft.create({
      data: {
        organizationId: p.organizationId,
        inventoryItemId: item.id,
        consignorId: p.consignorId,
        baseDetailsVersion: req.baseDetailsVersion,
        baseHeadline: req.baseHeadline,
        baseDescription: req.baseDescription,
        baseFormat: (req.baseFormat as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
        headline: req.proposedHeadline,
        description: req.proposedDescription,
        format: (req.proposedFormat as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
        createdById: p.userId,
        updatedById: p.userId,
      },
    });
    await tx.consignorChangeEvent.create({ data: { organizationId: p.organizationId, requestId: req.id, kind: "CANCELLED", userId: p.userId } });
    await audit(p, { action: "consignor_change.cancelled", entityType: "inventory", entityId: item.id, inventoryItemId: item.id, data: { requestId: req.id } }, tx);
  });
}

/** The photo, if it belongs to one of this consignor's books (the route then serves it like any photo). */
export async function ownPhoto(p: PortalPrincipal, assetId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(assetId)) throw notFound("התמונה");
  const asset = await db.photoAsset.findFirst({ where: { id: assetId, organizationId: p.organizationId, deletedAt: null, item: bookWhere(p) }, select: { id: true } });
  if (!asset) throw notFound("התמונה");
  return asset.id;
}

export const passwordChangeSchema = z.object({ current: z.string().min(1).max(200), next: z.string().min(1).max(200) });

/** "שינוי סיסמה" in the portal: the current password is required; other sessions of the account end. */
export async function changeOwnPassword(p: PortalPrincipal, input: z.infer<typeof passwordChangeSchema>) {
  const user = await db.user.findUniqueOrThrow({ where: { id: p.userId } });
  if (!user.passwordHash || !(await verifyPassword(input.current, user.passwordHash))) throw new AppError("VALIDATION", "הסיסמה הנוכחית שגויה");
  const problem = passwordProblem(input.next);
  if (problem) throw new AppError("VALIDATION", problem);
  const passwordHash = await hashPassword(input.next);
  await db.$transaction([
    db.user.update({ where: { id: p.userId }, data: { passwordHash } }),
    db.session.deleteMany({ where: { userId: p.userId, id: { not: p.sessionId } } }),
  ]);
  await audit(p, { action: "user.password_changed", entityType: "user", entityId: p.userId });
}

export type { Segment };
