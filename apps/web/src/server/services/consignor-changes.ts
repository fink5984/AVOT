import "server-only";
import { z } from "zod";
import { Prisma, type ConsignorChangeStatus } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { canUser } from "../auth/permissions";
import { segmentsSchema, readTextFormat, type Segment, type TextFormat } from "@/lib/rich-text";
import { normalizeQuery } from "@/lib/search-text";
import { photoReadiness } from "./photo-readiness";
import { assertBookCatalogEditable } from "./catalog-ownership";
import { getItemOrThrow, updateItem } from "./inventory";
import { FIELDS, FIELD_LABEL, formatJson, lotTargetOf, normalizeText, officialOf, readSegments, sameDescription, sameHeadline, type CatalogText, type ConsignorField, type LotTarget } from "./consignor-text";

/*
 * "שינויי המפקיד" - the editor's side of the consignor portal.
 *
 *   SUBMITTED ──"התחלת טיפול" (explicit)──▶ IN_REVIEW
 *   SUBMITTED / IN_REVIEW ──decide──▶ APPROVED | PARTIALLY_APPROVED | REJECTED       (CANCELLED: the consignor withdrew)
 *
 * Looking at a request changes nothing. Only an explicit decision by a person with consignorChange.decide writes the
 * official text, and it does so through updateItem (the one path every human edit takes: detailsVersion, textFormat,
 * the book ⇄ lot rule of lot-sync.ts, the review status, the audit) with the request's status change, its decision
 * record and its history event INSIDE THE SAME TRANSACTION, guarded by "status is still open": a request can never be
 * decided twice, and it is never marked approved without its text being written (or the reverse).
 *
 * Safety rules of a decision:
 *  - the reviewer's view must be current (expectedDetailsVersion) - details changed since the page loaded → refresh;
 *  - CONFLICT: when the official text of an approved field changed since the consignor's base, the reviewer must resolve
 *    it explicitly (resolveConflict + the final text they checked); nothing is merged automatically;
 *  - an APPROVED book keeps its approval only when the decider holds the final-approval permission (item.review.approve);
 *    otherwise the approval is withdrawn exactly as for any other edit. A book that was not approved never becomes
 *    approved through this path;
 *  - a combined lot's shared text and a lot text dedicated to its catalog are never overwritten; the latter only when the
 *    reviewer ticks "also update the catalog text" (a new LotDescriptionVersion keeps the previous one); a lot that was
 *    offered / sold or an archived catalog is never touched.
 * Requests are never deleted or edited after their decision; the consignor's original proposal, the base and the final
 * text are all kept.
 */

const OPEN: ConsignorChangeStatus[] = ["SUBMITTED", "IN_REVIEW"];

function assertView(user: UserPrincipal) {
  if (!canUser(user, "consignorChange.view")) throw forbidden();
}
function assertDecide(user: UserPrincipal) {
  if (!canUser(user, "consignorChange.decide")) throw forbidden();
}

type RequestRow = Prisma.ConsignorChangeRequestGetPayload<{ include: { events: true } }>;

async function names(ids: (string | null | undefined)[]) {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map<string, string>();
  const rows = await db.user.findMany({ where: { id: { in: list } }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}

const text = (h: string | null, d: string | null, f: unknown): CatalogText => ({ headline: h, description: d, format: readSegments(f) });

function requestDto(r: RequestRow, who: Map<string, string>, consignorName: string) {
  return {
    id: r.id,
    itemId: r.inventoryItemId,
    status: r.status,
    consignor: { id: r.consignorId, name: consignorName },
    submittedBy: who.get(r.submittedById) ?? "—",
    submittedAt: r.submittedAt.toISOString(),
    changedFields: r.changedFields as ConsignorField[],
    base: text(r.baseHeadline, r.baseDescription, r.baseFormat),
    baseDetailsVersion: r.baseDetailsVersion,
    proposed: text(r.proposedHeadline, r.proposedDescription, r.proposedFormat),
    final: r.decidedAt ? text(r.finalHeadline, r.finalDescription, r.finalFormat) : null,
    decision: (r.decision as DecisionRecord | null) ?? null,
    reviewStartedAt: r.reviewStartedAt?.toISOString() ?? null,
    reviewStartedBy: r.reviewStartedById ? (who.get(r.reviewStartedById) ?? "—") : null,
    decidedAt: r.decidedAt?.toISOString() ?? null,
    decidedBy: r.decidedById ? (who.get(r.decidedById) ?? "—") : null,
    cancelledAt: r.cancelledAt?.toISOString() ?? null,
    rejectionReason: r.rejectionReason,
    conflictResolved: r.conflictResolved,
    events: r.events
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((e) => ({ kind: e.kind, at: e.createdAt.toISOString(), by: e.userId ? (who.get(e.userId) ?? "—") : null })),
  };
}
export type ChangeRequestDto = ReturnType<typeof requestDto>;

export interface DecisionRecord {
  fields: Partial<Record<ConsignorField, "approved" | "edited" | "rejected">>;
  /** what happened to the book's approval ("מצב פרטי הפריט") */
  review: "kept_approved" | "approval_withdrawn" | "review_started" | "unchanged" | null;
  lotUpdated: boolean;
}

/** Everything the "שינויי המפקיד" panel of one book needs. */
export async function itemConsignorChanges(user: UserPrincipal, itemId: string) {
  assertView(user);
  const item = await getItemOrThrow(user.organizationId, itemId);
  const rows = await db.consignorChangeRequest.findMany({ where: { inventoryItemId: item.id, organizationId: user.organizationId }, include: { events: true }, orderBy: { submittedAt: "desc" }, take: 30 });
  if (!rows.length) return null;
  const consignors = await db.consignor.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.consignorId))] } }, select: { id: true, name: true } });
  const cName = new Map(consignors.map((c) => [c.id, c.name]));
  const who = await names(rows.flatMap((r) => [r.submittedById, r.reviewStartedById, r.decidedById, r.cancelledById, ...r.events.map((e) => e.userId)]));
  const dtos = rows.map((r) => requestDto(r, who, cName.get(r.consignorId) ?? "—"));
  const open = dtos.find((d) => OPEN.includes(d.status)) ?? null;
  const official = officialOf(item);
  const target = await lotTargetOf(item.id, item);
  return {
    official,
    officialVersion: item.detailsVersion,
    reviewStatus: item.reviewStatus,
    open,
    /** per changed field of the open request: the official text moved since the consignor's base */
    conflict: open ? conflictFields(open.base, official, open.changedFields) : [],
    target,
    history: dtos.filter((d) => d !== open),
    canDecide: canUser(user, "consignorChange.decide"),
    /** a decision keeps an approved book approved only for a final approver */
    canKeepApproval: canUser(user, "item.review.approve"),
  };
}
export type ItemConsignorChanges = NonNullable<Awaited<ReturnType<typeof itemConsignorChanges>>>;

function conflictFields(base: CatalogText, official: CatalogText, fields: readonly string[]): ConsignorField[] {
  return FIELDS.filter((f) => fields.includes(f) && (f === "headline" ? !sameHeadline(base.headline, official.headline) : !sameDescription(base, official)));
}

async function lockedRequest(tx: Tx, user: UserPrincipal, requestId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) throw notFound("הבקשה");
  await tx.$queryRaw`SELECT id FROM "ConsignorChangeRequest" WHERE id = ${requestId}::uuid FOR UPDATE`;
  const r = await tx.consignorChangeRequest.findFirst({ where: { id: requestId, organizationId: user.organizationId } });
  if (!r) throw notFound("הבקשה");
  return r;
}

/** "התחלת טיפול": an explicit act (opening the panel is not). The consignor can no longer withdraw the request. */
export async function startHandling(user: UserPrincipal, requestId: string) {
  assertDecide(user);
  return db.$transaction(async (tx) => {
    const r = await lockedRequest(tx, user, requestId);
    if (r.status === "IN_REVIEW") return { status: r.status };
    if (r.status !== "SUBMITTED") throw new AppError("CONFLICT", "הבקשה כבר טופלה או בוטלה.");
    await tx.consignorChangeRequest.update({ where: { id: r.id }, data: { status: "IN_REVIEW", reviewStartedAt: new Date(), reviewStartedById: user.userId } });
    await tx.consignorChangeEvent.create({ data: { organizationId: user.organizationId, requestId: r.id, kind: "REVIEW_STARTED", userId: user.userId } });
    await audit(user, { action: "consignor_change.review_started", entityType: "inventory", entityId: r.inventoryItemId, inventoryItemId: r.inventoryItemId, data: { requestId: r.id } }, tx);
    return { status: "IN_REVIEW" as const };
  });
}

const fieldDecision = z.object({
  action: z.enum(["approve", "reject"]),
  /** the reviewer's own correction of the proposed value ("עריכה לפני אישור"); omitted = the consignor's proposal as is */
  text: z.string().max(20000).nullish(),
  /** description only: formatting of the edited text */
  format: segmentsSchema.nullish(),
});

export const decideSchema = z.object({
  /** InventoryItem.detailsVersion the reviewer's page showed: the official text cannot have moved unseen */
  expectedDetailsVersion: z.number().int().min(0),
  headline: fieldDecision.optional(),
  description: fieldDecision.optional(),
  /** a short reason shown to the consignor (rejection) */
  reason: z.string().trim().max(1000).nullish(),
  /** the official text changed since the consignor's base and the reviewer checked the final text against it */
  resolveConflict: z.boolean().optional(),
  /** an ordinary lot whose catalog text is dedicated (differs from the book): write the approved text there too */
  updateLotText: z.boolean().optional(),
});

/** Approve all / some fields (as proposed or after the reviewer's correction) or reject. One transaction. */
export async function decide(user: UserPrincipal, requestId: string, input: z.infer<typeof decideSchema>) {
  assertDecide(user);
  const req = await db.consignorChangeRequest.findFirst({ where: { id: requestId, organizationId: user.organizationId } });
  if (!req) throw notFound("הבקשה");
  if (!OPEN.includes(req.status)) throw new AppError("CONFLICT", "הבקשה כבר טופלה (אושרה, נדחתה או בוטלה). רעננו את הדף.", { code: "ALREADY_DECIDED" });
  const fields = req.changedFields as ConsignorField[];
  for (const f of fields) if (!input[f]) throw new AppError("VALIDATION", `יש להחליט על כל שדה שהמפקיד שינה (${FIELD_LABEL[f]}).`);

  const proposed = text(req.proposedHeadline, req.proposedDescription, req.proposedFormat);
  const base = text(req.baseHeadline, req.baseDescription, req.baseFormat);
  const approved = fields.filter((f) => input[f]!.action === "approve");
  const rejected = fields.filter((f) => input[f]!.action === "reject");
  // approving a proposal writes the official text: while the consignor manages the catalog content only an admin may (a rejection changes nothing)
  if (approved.length) await assertBookCatalogEditable(user, req.inventoryItemId);
  const status: ConsignorChangeStatus = approved.length === 0 ? "REJECTED" : rejected.length ? "PARTIALLY_APPROVED" : "APPROVED";

  // the final value of every approved field: the reviewer's correction, or the consignor's proposal
  const final: CatalogText = { headline: null, description: null, format: null };
  const fieldRecord: DecisionRecord["fields"] = {};
  for (const f of rejected) fieldRecord[f] = "rejected";
  if (approved.includes("headline")) {
    const given = input.headline!.text;
    final.headline = given !== undefined ? normalizeText({ headline: given }).headline : proposed.headline;
    fieldRecord.headline = sameHeadline(final.headline, proposed.headline) ? "approved" : "edited";
  }
  if (approved.includes("description")) {
    const d = input.description!;
    const t = d.text !== undefined ? normalizeText({ description: d.text, format: d.format }) : proposed;
    final.description = t.description;
    final.format = t.format;
    fieldRecord.description = sameDescription(t, proposed) ? "approved" : "edited";
  }

  const decidedAt = new Date();
  const eventKind = status;
  const closeRequest = async (tx: Tx, appliedVersion: number | null, review: DecisionRecord["review"], lotUpdated: boolean, conflictResolved: boolean) => {
    const decision: DecisionRecord = { fields: fieldRecord, review, lotUpdated };
    const done = await tx.consignorChangeRequest.updateMany({
      where: { id: req.id, status: { in: OPEN } },
      data: {
        status,
        decidedAt,
        decidedById: user.userId,
        decision: asJson(decision),
        finalHeadline: approved.includes("headline") ? final.headline : null,
        finalDescription: approved.includes("description") ? final.description : null,
        finalFormat: approved.includes("description") ? (formatJson(final.format) ?? Prisma.DbNull) : Prisma.DbNull,
        appliedDetailsVersion: appliedVersion,
        conflictResolved,
        rejectionReason: input.reason?.trim() || null,
        // a request decided straight from SUBMITTED was handled by the decider
        reviewStartedAt: req.reviewStartedAt ?? decidedAt,
        reviewStartedById: req.reviewStartedById ?? user.userId,
      },
    });
    if (done.count !== 1) throw new AppError("CONFLICT", "הבקשה כבר טופלה על ידי משתמש אחר. רעננו את הדף.", { code: "ALREADY_DECIDED" });
    await tx.consignorChangeEvent.create({ data: { organizationId: user.organizationId, requestId: req.id, kind: eventKind, userId: user.userId, data: asJson({ fields: fieldRecord, review, lotUpdated, reason: input.reason?.trim() || null }) } });
    await audit(user, {
      action: status === "REJECTED" ? "consignor_change.rejected" : status === "APPROVED" ? "consignor_change.approved" : "consignor_change.partially_approved",
      entityType: "inventory",
      entityId: req.inventoryItemId,
      inventoryItemId: req.inventoryItemId,
      data: asJson({ requestId: req.id, consignorId: req.consignorId, fields: fieldRecord, review, lotUpdated, conflictResolved, reason: input.reason?.trim() || null }),
    }, tx);
  };

  if (status === "REJECTED") {
    await db.$transaction((tx) => closeRequest(tx, null, null, false, false));
    return { status };
  }

  const item = await getItemOrThrow(user.organizationId, req.inventoryItemId);
  if (item.detailsVersion !== input.expectedDetailsVersion) {
    throw new AppError("CONFLICT", "פרטי הספר עודכנו מאז שפתחתם את הבקשה. רעננו את הדף כדי להשוות מול הנוסח הרשמי העדכני לפני האישור.", { code: "STALE_DETAILS", detailsVersion: item.detailsVersion });
  }
  const official = officialOf(item);
  const conflicts = conflictFields(base, official, approved);
  if (conflicts.length && !input.resolveConflict) {
    throw new AppError("CONFLICT", `הנוסח הרשמי (${conflicts.map((f) => FIELD_LABEL[f]).join(", ")}) השתנה מאז שהמפקיד התחיל לערוך. יש לבדוק את ההשוואה מול הנוסח הרשמי העדכני ולאשר נוסח סופי.`, { code: "CONSIGNOR_CONFLICT", fields: conflicts });
  }

  const patch: Parameters<typeof updateItem>[2] = {};
  if (approved.includes("headline")) patch.catalogHeadline = final.headline;
  if (approved.includes("description")) {
    patch.catalogDescription = final.description;
    patch.textFormat = { catalogDescription: final.format ?? null };
  }
  const changesOfficial = (approved.includes("headline") && !sameHeadline(final.headline, official.headline)) || (approved.includes("description") && !sameDescription(final, official));

  // where it lands: decided against the CURRENT state of the book's lot (it may differ from the time of submission)
  const target: LotTarget = await lotTargetOf(item.id, item);
  const writeLot = !!input.updateLotText && target.kind === "single" && target.open && !target.synced;
  if (input.updateLotText && !writeLot) throw new AppError("VALIDATION", "אין נוסח ייעודי פתוח לעדכון בקטלוג (הספר אינו בלוט רגיל פתוח, או שהנוסח בקטלוג כבר זהה לנוסח הספר).");

  // an approved book stays approved with the consignor's correction only while its photography is still complete: otherwise
  // the approval is withdrawn like for any other edit (the decision itself is never blocked)
  const keepApproval = item.reviewStatus === "APPROVED" && canUser(user, "item.review.approve") && (await photoReadiness(item.id, db, { action: "approve" })).ready;
  const review: DecisionRecord["review"] = !changesOfficial ? "unchanged" : item.reviewStatus === "APPROVED" ? (keepApproval ? "kept_approved" : "approval_withdrawn") : item.reviewStatus === "PENDING_REVIEW" ? "review_started" : "unchanged";

  if (!changesOfficial) {
    // the approved values are already the official text (e.g. an editor made the same correction meanwhile)
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${item.id}::uuid FOR UPDATE`;
      const now = await tx.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, select: { detailsVersion: true } });
      if (now.detailsVersion !== input.expectedDetailsVersion) throw new AppError("CONFLICT", "פרטי הספר עודכנו בינתיים. רעננו את הדף.", { code: "STALE_DETAILS" });
      await closeRequest(tx, now.detailsVersion, review, false, conflicts.length > 0);
    });
    return { status, review };
  }

  await updateItem(user, item.id, patch, {
    expectedVersion: input.expectedDetailsVersion,
    source: "consignor",
    auditData: { consignorRequestId: req.id, consignorId: req.consignorId },
    reapprove: keepApproval ? { reason: "אושר מחדש עם תיקוני המפקיד", refType: "consignor_change", refId: req.id } : undefined,
    inTx: async (tx, updated) => {
      let lotUpdated = false;
      if (writeLot) lotUpdated = await writeLotText(tx, user, target.lotId, approved, final);
      await closeRequest(tx, updated.detailsVersion, review, lotUpdated, conflicts.length > 0);
    },
  });
  return { status, review };
}

/** The reviewer's explicit "also update the catalog text" of an ordinary open lot with dedicated text: a new lot version. */
async function writeLotText(tx: Tx, user: UserPrincipal, lotId: string, fields: ConsignorField[], final: CatalogText) {
  const lot = await tx.lot.findUniqueOrThrow({ where: { id: lotId } });
  const data: Prisma.LotUncheckedUpdateInput = {};
  if (fields.includes("headline")) data.shortDescription = final.headline;
  if (fields.includes("description")) {
    data.description = final.description;
    const fmt: TextFormat = { ...readTextFormat(lot.textFormat) };
    if (final.format?.length) fmt.description = final.format as Segment[];
    else delete fmt.description;
    data.textFormat = Object.keys(fmt).length ? asJson(fmt) : Prisma.DbNull;
  }
  const u = await tx.lot.update({ where: { id: lotId }, data });
  const last = await tx.lotDescriptionVersion.aggregate({ where: { lotId }, _max: { version: true } });
  await tx.lotDescriptionVersion.create({ data: { lotId, version: (last._max.version ?? 0) + 1, title: u.title, shortDescription: u.shortDescription, description: u.description, source: "MANUAL", createdById: user.userId } });
  await audit(user, { action: "lot.consignor_text_applied", entityType: "lot", entityId: lotId, lotId, inventoryItemId: lot.inventoryItemId, data: { fields, replacedText: (lot.description ?? "").slice(0, 300) } }, tx);
  return true;
}

/* ───────────── lists: "עדכוני מפקידים" and the small badges in the inventory / catalog lists ───────────── */

export { openChangeRequests } from "./consignor-text";

export const CHANGE_STATUSES = ["SUBMITTED", "IN_REVIEW", "APPROVED", "PARTIALLY_APPROVED", "REJECTED", "CANCELLED"] as const;
export const listSchema = z.object({
  /** "open" (default) = waiting + in review; "all"; or one status */
  status: z.enum(["open", "all", ...CHANGE_STATUSES]).default("open"),
  consignorId: z.string().uuid().optional(),
  q: z.string().max(100).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
const PAGE = 50;

export async function listConsignorChanges(user: UserPrincipal, o: z.infer<typeof listSchema>) {
  assertView(user);
  const where: Prisma.ConsignorChangeRequestWhereInput = { organizationId: user.organizationId };
  if (o.status === "open") where.status = { in: OPEN };
  else if (o.status !== "all") where.status = o.status;
  if (o.consignorId) where.consignorId = o.consignorId;
  if (o.from || o.to) where.submittedAt = { ...(o.from ? { gte: new Date(`${o.from}T00:00:00`) } : {}), ...(o.to ? { lt: new Date(new Date(`${o.to}T00:00:00`).getTime() + 86_400_000) } : {}) };
  const q = normalizeQuery(o.q ?? "");
  if (q) where.item = { OR: [{ title: { contains: q, mode: "insensitive" } }, { inventoryNumber: { contains: q, mode: "insensitive" } }, { barcode: { contains: q, mode: "insensitive" } }] };
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);
  const [total, rows, submitted, inReview, approvedRecent] = await Promise.all([
    db.consignorChangeRequest.count({ where }),
    db.consignorChangeRequest.findMany({
      where,
      // what needs handling first, oldest first; decided ones newest first
      orderBy: o.status === "open" ? [{ status: "asc" }, { submittedAt: "asc" }] : [{ submittedAt: "desc" }],
      skip: (o.page - 1) * PAGE,
      take: PAGE,
      include: { item: { select: { id: true, inventoryNumber: true, title: true } }, consignor: { select: { id: true, name: true } } },
    }),
    db.consignorChangeRequest.count({ where: { organizationId: user.organizationId, status: "SUBMITTED" } }),
    db.consignorChangeRequest.count({ where: { organizationId: user.organizationId, status: "IN_REVIEW" } }),
    db.consignorChangeRequest.count({ where: { organizationId: user.organizationId, status: { in: ["APPROVED", "PARTIALLY_APPROVED"] }, decidedAt: { gte: weekAgo } } }),
  ]);
  const who = await names(rows.flatMap((r) => [r.submittedById, r.decidedById]));
  // the book's current lot (for the "open in catalog" link)
  const members = await db.lotMember.findMany({ where: { inventoryItemId: { in: rows.map((r) => r.inventoryItemId) }, isActive: true, removedAt: null }, select: { inventoryItemId: true, lotId: true } });
  const lotOf = new Map(members.map((m) => [m.inventoryItemId, m.lotId]));
  return {
    total,
    page: o.page,
    pages: Math.max(1, Math.ceil(total / PAGE)),
    counts: { submitted, inReview, approvedRecent },
    rows: rows.map((r) => ({
      id: r.id,
      status: r.status,
      item: r.item,
      lotId: lotOf.get(r.inventoryItemId) ?? null,
      consignor: r.consignor,
      submittedBy: who.get(r.submittedById) ?? "—",
      submittedAt: r.submittedAt.toISOString(),
      changedFields: r.changedFields as ConsignorField[],
      decidedAt: r.decidedAt?.toISOString() ?? null,
      decidedBy: r.decidedById ? (who.get(r.decidedById) ?? "—") : null,
    })),
  };
}

/** Number of requests waiting for a first look (the sidebar counter). */
export async function waitingCount(orgId: string) {
  return db.consignorChangeRequest.count({ where: { organizationId: orgId, status: "SUBMITTED" } });
}

/**
 * One cheap value for the shared poll of an open book (see AiActivity): the consignor's draft (last save) and the newest
 * request (id + status). When either differs from what a page holds, the page refreshes - so a consignor's edit, a
 * submission or a withdrawal appears for the editors without a manual reload.
 */
export async function consignorStamp(orgId: string, itemId: string) {
  const [draft, req, member] = await Promise.all([
    db.consignorEditDraft.aggregate({ where: { organizationId: orgId, inventoryItemId: itemId }, _max: { updatedAt: true }, _count: { _all: true } }),
    db.consignorChangeRequest.findFirst({ where: { organizationId: orgId, inventoryItemId: itemId }, orderBy: { updatedAt: "desc" }, select: { id: true, status: true, updatedAt: true } }),
    // the starting price (the consignor may set it from their own area)
    db.lotMember.findFirst({ where: { organizationId: orgId, inventoryItemId: itemId, isActive: true, removedAt: null }, select: { lot: { select: { priceVersion: true } } } }),
  ]);
  const owner = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: orgId }, select: { ownerPriceVersion: true } });
  return { price: (member?.lot.priceVersion ?? 0) * 100_000 + (owner?.ownerPriceVersion ?? 0), draft: draft._count._all ? (draft._max.updatedAt?.getTime() ?? 0) : 0, req: req ? `${req.id}:${req.status}:${req.updatedAt.getTime()}` : "" };
}
