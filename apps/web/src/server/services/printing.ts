import "server-only";
import { z } from "zod";
import { formatZoneCode, shelfDisplayName } from "@avot/shared";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import { log } from "../log";
import type { DevicePrincipal, UserPrincipal } from "../auth/principal";
import type { LabelContent } from "@avot/shared";
import { labelStock, layoutFor, renderZpl, type PrintLabel } from "../labels/zpl";
import { renderLabel, renderLabelPng } from "../labels/render";
import { getLabelProfiles, sampleLabel } from "./label-templates";
import { logoPngBase64 } from "../labels/render";
import { locationInclude } from "./location-label";
import { isOnline } from "./devices";

/*
 * Central label printing.
 *
 *   browser / phone ── POST /api/print/jobs ──▶ PrintJob (PENDING, durable in PostgreSQL)
 *   print agent (a paired Device of kind PRINT, sitting next to the printer) ── outbound HTTPS ──▶
 *       claim → server renders ZPL → agent sends it to the printer (TCP 9100 / Windows spooler) → report
 *
 * The server never connects to a printer's local address. A job moves PENDING → CLAIMED → SENT → DONE.
 * SENT means "written to the printer"; only DONE (the printer answered that nothing is left in its
 * buffer) is shown as printed — printers that cannot report stay at SENT and say so in the UI.
 */

export const MAX_LABELS_PER_JOB = 40;
/**
 * Print safety. Up to SAFE_LABELS a click prints at once (no dialog, no delay — workers click the book's printer
 * button again and again on purpose). More than that needs a confirmation; TYPED_LABELS and above needs the final
 * number typed. Checked HERE, so a direct API call cannot skip it.
 */
export const SAFE_LABELS = 5;
export const TYPED_LABELS = 50;
export type PrintConfirmation = {
  level: "confirm" | "typed";
  labels: number;
  items: number;
  copies: number;
  printerName: string;
  kindLabel: string;
};
/** a claimed job nobody reported on within this window is handed out again (the agent is gone) */
const CLAIM_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 3;

/** what the person changed in the parcel sticker window before printing (never stored on the shipment) */
export type ShipmentLabelEdit = { recipient?: string; address?: string; phone?: string; books?: number; catalogId?: string };
export type PrintItemRef = { type: "BOOK" | "LOCATION" | "ZONE" | "SHIPMENT" | "PARCEL"; id: string; edit?: ShipmentLabelEdit };

export const printRequestSchema = z.object({
  /** books, shelves and columns to print — any mix */
  items: z.array(z.object({ type: z.enum(["BOOK", "LOCATION", "ZONE", "SHIPMENT", "PARCEL"]), id: z.string().uuid(), edit: z.object({ books: z.number().int().min(1).max(99).optional(), catalogId: z.string().uuid().optional(), recipient: z.string().trim().max(200).optional(), address: z.string().trim().max(600).optional(), phone: z.string().trim().max(60).optional() }).optional() })).max(2000).default([]),
  /** every shelf (+ the column label) of a column */
  zoneId: z.string().uuid().optional(),
  /** every shelf and column label of a warehouse */
  warehouseId: z.string().uuid().optional(),
  copies: z.number().int().min(1).max(20).default(1),
  printerId: z.string().uuid().optional(),
  /** key of the click: the same key never creates (or prints) the batch twice */
  idemKey: z.string().min(8).max(100).optional(),
  /** the person saw the confirmation window (6+ labels) */
  confirmed: z.boolean().optional(),
  /** the final number of labels, typed by the person (50+ labels) */
  confirmCount: z.number().int().min(1).optional(),
});
export type PrintRequest = z.input<typeof printRequestSchema>;

export const printerSchema = z.object({
  name: z.string().trim().min(1, "שם המדפסת נדרש").max(100),
  model: z.string().trim().max(100).nullish(),
  connection: z.enum(["NETWORK", "WINDOWS"]).default("NETWORK"),
  host: z
    .string()
    .trim()
    .max(200)
    .regex(/^[A-Za-z0-9._-]+$/, "כתובת לא תקינה")
    .nullish(),
  port: z.number().int().min(1).max(65535).default(9100),
  windowsName: z.string().trim().max(200).nullish(),
  labelSize: z.enum(["50x25", "57x32", "70x40", "100x50"]).default("57x32"),
  dotsPerMm: z.union([z.literal(8), z.literal(12)]).default(8),
  /** ZPL: raw ZPL (Zebra and compatibles). GDI: the station draws the label through the Windows driver — any printer that has one. */
  language: z.enum(["ZPL", "GDI"]).default("ZPL"),
  agentId: z.string().uuid().nullish(),
  isPrimary: z.boolean().optional(),
  active: z.boolean().optional(),
});
export const printerPatchSchema = printerSchema.partial();

/* ───────────────────────── printers ───────────────────────── */

function validateConnection(p: { connection?: string; host?: string | null; windowsName?: string | null }) {
  if (p.connection === "NETWORK" && !p.host) throw new AppError("VALIDATION", "מדפסת רשת דורשת כתובת IP");
  if (p.connection === "WINDOWS" && !p.windowsName) throw new AppError("VALIDATION", "יש לציין את שם המדפסת ב-Windows");
}

export async function listPrinters(orgId: string) {
  const [printers, agents] = await Promise.all([
    db.printer.findMany({ where: { organizationId: orgId }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }] }),
    db.device.findMany({ where: { organizationId: orgId, revokedAt: null, OR: [{ kind: "PRINT" }, { printStatus: { not: Prisma.DbNull } }] }, orderBy: { name: "asc" } }),
  ]);
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const jobStats = await db.printJob.groupBy({ by: ["status"], where: { organizationId: orgId, OR: [{ status: { in: ["PENDING", "CLAIMED"] } }, { status: "FAILED", createdAt: { gte: since } }] }, _count: { _all: true } });
  const n = (st: string) => jobStats.find((x) => x.status === st)?._count._all ?? 0;
  return {
    /** work waiting for the print station — visible to admins even when nobody is at the station's computer */
    queue: { pending: n("PENDING"), claimed: n("CLAIMED"), failedToday: n("FAILED") },
    agents: agents.map((a) => ({ id: a.id, name: a.name, kind: a.kind, machineName: a.machineName, agentVersion: a.agentVersion, online: isOnline(a.lastSeenAt), lastSeenAt: a.lastSeenAt?.toISOString() ?? null })),
    printers: printers.map((p) => {
      const agent = agents.find((a) => a.id === p.agentId) ?? (p.agentId ? undefined : agents.find((a) => isOnline(a.lastSeenAt)) ?? agents[0]);
      return { ...p, agentOnline: agent ? isOnline(agent.lastSeenAt) : false, agentName: agent?.name ?? null };
    }),
  };
}

export async function createPrinter(user: UserPrincipal, raw: z.input<typeof printerSchema>) {
  const input = printerSchema.parse(raw);
  validateConnection(input);
  const count = await db.printer.count({ where: { organizationId: user.organizationId } });
  const makePrimary = input.isPrimary ?? count === 0;
  const printer = await db.$transaction(async (tx) => {
    if (makePrimary) await tx.printer.updateMany({ where: { organizationId: user.organizationId, isPrimary: true }, data: { isPrimary: false } });
    return tx.printer.create({
      data: {
        organizationId: user.organizationId,
        name: input.name,
        model: input.model ?? null,
        connection: input.connection,
        host: input.host ?? null,
        port: input.port,
        windowsName: input.windowsName ?? null,
        labelSize: input.labelSize,
        dotsPerMm: input.dotsPerMm,
        language: input.language,
        agentId: input.agentId ?? null,
        isPrimary: makePrimary,
        active: input.active ?? true,
      },
    });
  });
  await audit(user, { action: "printer.created", entityType: "settings", entityId: printer.id, data: { name: printer.name } });
  return printer;
}

export async function updatePrinter(user: UserPrincipal, id: string, input: z.infer<typeof printerPatchSchema>) {
  const existing = await db.printer.findFirst({ where: { id, organizationId: user.organizationId } });
  if (!existing) throw notFound("המדפסת");
  validateConnection({ connection: input.connection ?? existing.connection, host: input.host === undefined ? existing.host : input.host, windowsName: input.windowsName === undefined ? existing.windowsName : input.windowsName });
  const printer = await db.$transaction(async (tx) => {
    if (input.isPrimary) await tx.printer.updateMany({ where: { organizationId: user.organizationId, isPrimary: true, id: { not: id } }, data: { isPrimary: false } });
    return tx.printer.update({ where: { id }, data: { ...input, isPrimary: input.active === false ? false : input.isPrimary } });
  });
  await audit(user, { action: "printer.updated", entityType: "settings", entityId: id, data: input as object });
  return printer;
}

export async function deletePrinter(user: UserPrincipal, id: string) {
  const existing = await db.printer.findFirst({ where: { id, organizationId: user.organizationId } });
  if (!existing) throw notFound("המדפסת");
  await db.$transaction(async (tx) => {
    // queued jobs of a removed printer fall back to the primary printer (printerId → null)
    await tx.printer.delete({ where: { id } });
    if (existing.isPrimary) {
      const next = await tx.printer.findFirst({ where: { organizationId: user.organizationId, active: true }, orderBy: { createdAt: "asc" } });
      if (next) await tx.printer.update({ where: { id: next.id }, data: { isPrimary: true } });
    }
  });
  await audit(user, { action: "printer.deleted", entityType: "settings", entityId: id, data: { name: existing.name } });
}

async function resolvePrinter(orgId: string, printerId?: string) {
  const printer = printerId
    ? await db.printer.findFirst({ where: { id: printerId, organizationId: orgId } })
    : await db.printer.findFirst({ where: { organizationId: orgId, isPrimary: true, active: true } });
  if (!printer) throw new AppError("CONFLICT", printerId ? "המדפסת לא נמצאה" : "לא הוגדרה מדפסת ראשית. הגדירו מדפסת בהגדרות ← מדפסת תוויות.");
  if (!printer.active) throw new AppError("CONFLICT", "המדפסת מושבתת");
  return printer;
}

/* ───────────────────────── queue ───────────────────────── */

const zoneOf = (z: { code: string; warehouse: { code: string; isDefault: boolean } }) => formatZoneCode({ warehouse: z.warehouse.isDefault ? null : z.warehouse.code, zone: z.code });

async function expandRequest(orgId: string, req: z.output<typeof printRequestSchema>): Promise<PrintItemRef[]> {
  const out: PrintItemRef[] = [...req.items];
  if (req.zoneId) {
    const zone = await db.warehouseZone.findFirst({
      where: { id: req.zoneId, warehouse: { organizationId: orgId } },
      include: { shelves: { where: { deletedAt: null }, orderBy: { sortOrder: "asc" }, include: { locations: { where: { active: true, mergedIntoId: null }, orderBy: { sortKey: "asc" } } } } },
    });
    if (!zone || zone.deletedAt) throw notFound("העמודה");
    out.push({ type: "ZONE", id: zone.id });
    for (const s of zone.shelves) for (const l of s.locations) out.push({ type: "LOCATION", id: l.id });
  }
  if (req.warehouseId) {
    const wh = await db.warehouse.findFirst({
      where: { id: req.warehouseId, organizationId: orgId },
      include: { zones: { where: { deletedAt: null }, orderBy: { sortOrder: "asc" }, include: { shelves: { where: { deletedAt: null }, orderBy: { sortOrder: "asc" }, include: { locations: { where: { active: true, mergedIntoId: null }, orderBy: { sortKey: "asc" } } } } } } },
    });
    if (!wh) throw notFound("המחסן");
    for (const z of wh.zones) {
      out.push({ type: "ZONE", id: z.id });
      for (const s of z.shelves) for (const l of s.locations) out.push({ type: "LOCATION", id: l.id });
    }
  }
  // the same thing twice in one request is one label (copies is the way to ask for more)
  const seen = new Set<string>();
  return out.filter((i) => (seen.has(`${i.type}:${i.id}`) ? false : (seen.add(`${i.type}:${i.id}`), true)));
}

/** Creates the print job(s) for a click. Idempotent on idemKey. Returns the jobs (several for big batches). */
export async function createPrintJobs(user: UserPrincipal, input: z.input<typeof printRequestSchema>, opts: { allowNoPrinter?: boolean } = {}) {
  const req = printRequestSchema.parse(input);
  // allowNoPrinter (automatic labels after a photo session): with no primary printer the job is still queued, with no
  // printer, and waits — the agent only claims it once a primary printer exists. The click that made it is never refused.
  const printer = opts.allowNoPrinter && !req.printerId ? await db.printer.findFirst({ where: { organizationId: user.organizationId, isPrimary: true, active: true } }) : await resolvePrinter(user.organizationId, req.printerId);
  const items = await expandRequest(user.organizationId, req);
  if (!items.length) throw new AppError("VALIDATION", "לא נבחרו תוויות להדפסה");

  // validate and summarise (ids that do not belong to this organization are refused, not skipped)
  const bookIds = items.filter((i) => i.type === "BOOK").map((i) => i.id);
  const locIds = items.filter((i) => i.type === "LOCATION").map((i) => i.id);
  const zoneIds = items.filter((i) => i.type === "ZONE").map((i) => i.id);
  const shipIds = items.filter((i) => i.type === "SHIPMENT").map((i) => i.id);
  const parcelIds = [...new Set(items.filter((i) => i.type === "PARCEL").map((i) => i.id))];
  // a sticker on its own: only the customer must exist, nothing else is read or changed
  if (parcelIds.length && (await db.customer.count({ where: { organizationId: user.organizationId, id: { in: parcelIds } } })) !== parcelIds.length) throw new AppError("NOT_FOUND", "הלקוח לא נמצא");
  const [books, locs, zones, ships] = await Promise.all([
    bookIds.length ? db.inventoryItem.findMany({ where: { organizationId: user.organizationId, id: { in: bookIds }, deletionRequestedAt: null }, select: { id: true, inventoryNumber: true, title: true } }) : [],
    locIds.length ? db.storageLocation.count({ where: { organizationId: user.organizationId, id: { in: locIds } } }) : 0,
    zoneIds.length ? db.warehouseZone.count({ where: { id: { in: zoneIds }, warehouse: { organizationId: user.organizationId } } }) : 0,
    shipIds.length ? db.shipment.count({ where: { organizationId: user.organizationId, id: { in: shipIds }, status: { not: "CANCELLED" } } }) : 0,
  ]);
  if (books.length !== bookIds.length || locs !== locIds.length || zones !== zoneIds.length || ships !== shipIds.length) throw new AppError("NOT_FOUND", "חלק מהפריטים להדפסה לא נמצאו");

  // safety: the count is the real number of labels that will leave the printer (items × copies), never the number of books
  const totalLabels = items.length * req.copies;
  const needs = totalLabels >= TYPED_LABELS ? "typed" : totalLabels > SAFE_LABELS ? "confirm" : null;
  if (needs) {
    // a retry of a request that was already accepted is not a new print: it returns what exists
    const first = req.idemKey ? await db.printJob.findUnique({ where: { organizationId_idemKey: { organizationId: user.organizationId, idemKey: `${req.idemKey}:0` } } }) : null;
    const ok = needs === "typed" ? req.confirmed === true && req.confirmCount === totalLabels : req.confirmed === true;
    if (!first && !ok) {
      const kinds = new Set(items.map((i) => i.type));
      const kindLabel = kinds.size > 1 ? "מדבקות מעורבות" : kinds.has("SHIPMENT") || kinds.has("PARCEL") ? "מדבקות משלוח" : kinds.has("BOOK") ? "מדבקות ספרים" : kinds.has("LOCATION") ? "מדבקות מדפים" : "מדבקות עמודות";
      const details: PrintConfirmation = { level: needs, labels: totalLabels, items: items.length, copies: req.copies, printerName: printer?.name ?? "המדפסת הראשית", kindLabel };
      const wrongCount = needs === "typed" && req.confirmed === true && req.confirmCount !== undefined;
      throw new AppError("CONFIRMATION_REQUIRED", wrongCount ? "המספר שהוקלד אינו כמות המדבקות" : `נדרש אישור להדפסת ${totalLabels} מדבקות`, details);
    }
  }

  const chunks: PrintItemRef[][] = [];
  for (let i = 0; i < items.length; i += MAX_LABELS_PER_JOB) chunks.push(items.slice(i, i + MAX_LABELS_PER_JOB));
  const bookInfo = new Map(books.map((b) => [b.id, b]));

  const jobs = [];
  for (let n = 0; n < chunks.length; n++) {
    const chunk = chunks[n]!;
    const idemKey = req.idemKey ? `${req.idemKey}:${n}` : null;
    if (idemKey) {
      const prior = await db.printJob.findUnique({ where: { organizationId_idemKey: { organizationId: user.organizationId, idemKey } } });
      if (prior) {
        jobs.push(prior);
        continue;
      }
    }
    const first = chunk[0]!;
    const summary =
      first.type === "BOOK"
        ? `${bookInfo.get(first.id)?.inventoryNumber ?? ""} · ${bookInfo.get(first.id)?.title ?? ""}`.slice(0, 120)
        : first.type === "LOCATION"
          ? "תווית מדף"
          : first.type === "SHIPMENT" || first.type === "PARCEL"
            ? "מדבקת משלוח"
            : "תווית עמודה";
    try {
      const job = await db.printJob.create({
        data: {
          organizationId: user.organizationId,
          printerId: printer?.id ?? null,
          kind: chunk.every((c) => c.type === "BOOK") ? "BOOK" : "LOCATION",
          items: chunk as unknown as Prisma.InputJsonValue,
          copies: req.copies,
          labelCount: chunk.length * req.copies,
          idemKey,
          batchLabelCount: totalLabels,
          confirmedCount: needs ? (needs === "typed" ? req.confirmCount : totalLabels) : null,
          summary: chunk.length > 1 ? `${summary} ועוד ${chunk.length - 1}` : summary,
          createdById: user.userId,
        },
      });
      jobs.push(job);
    } catch (err) {
      // a concurrent request with the same key won the race
      const prior = idemKey ? await db.printJob.findUnique({ where: { organizationId_idemKey: { organizationId: user.organizationId, idemKey } } }) : null;
      if (!prior) throw err;
      jobs.push(prior);
    }
  }
  await audit(user, { action: "print.requested", entityType: "settings", entityId: jobs[0]?.id, data: { labels: totalLabels, items: items.length, copies: req.copies, jobs: jobs.length, confirmed: needs ?? "none", printer: printer?.name ?? null } });
  return jobs;
}

/** "הדפסת ניסיון": the generic test label, or a sample of one label type with the saved calibration (kind BOOK / LOCATION / ZONE). */
export async function createTestPrint(user: UserPrincipal, printerId: string, kind: "TEST" | "BOOK" | "LOCATION" | "ZONE" = "TEST") {
  const printer = await resolvePrinter(user.organizationId, printerId);
  const job = await db.printJob.create({
    data: {
      organizationId: user.organizationId,
      printerId: printer.id,
      kind: "TEST",
      items: [{ type: "TEST", sample: kind }] as unknown as Prisma.InputJsonValue,
      copies: 1,
      labelCount: 1,
      summary: kind === "TEST" ? "הדפסת ניסיון" : `הדפסת ניסיון · ${{ BOOK: "תווית ספר", LOCATION: "תווית מדף", ZONE: "תווית עמודה" }[kind]}`,
      createdById: user.userId,
    },
  });
  await audit(user, { action: "print.test", entityType: "settings", entityId: printer.id });
  return job;
}

export async function listPrintJobs(orgId: string, opts: { limit?: number; status?: string } = {}) {
  const jobs = await db.printJob.findMany({
    where: { organizationId: orgId, ...(opts.status ? { status: opts.status as never } : {}) },
    orderBy: { createdAt: "desc" },
    take: Math.min(opts.limit ?? 50, 200),
    include: { printer: { select: { name: true } } },
  });
  const users = await db.user.findMany({ where: { id: { in: jobs.map((j) => j.createdById).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
  const names = new Map(users.map((u) => [u.id, u.name]));
  return jobs.map((j) => ({
    id: j.id,
    kind: j.kind,
    status: j.status,
    summary: j.summary,
    labelCount: j.labelCount,
    attempts: j.attempts,
    error: j.error,
    printerName: j.printer?.name ?? null,
    createdBy: j.createdById ? (names.get(j.createdById) ?? null) : null,
    createdAt: j.createdAt.toISOString(),
    sentAt: j.sentAt?.toISOString() ?? null,
    doneAt: j.doneAt?.toISOString() ?? null,
  }));
}

export async function getPrintJob(orgId: string, id: string) {
  const j = await db.printJob.findFirst({ where: { id, organizationId: orgId } });
  if (!j) throw notFound("משימת ההדפסה");
  return j;
}

/** New job with the same content (the old one stays in the log). */
export async function reprintJob(user: UserPrincipal, id: string, confirm: { confirmed?: boolean; confirmCount?: number } = {}) {
  const old = await getPrintJob(user.organizationId, id);
  const printer = await resolvePrinter(user.organizationId, old.printerId ?? undefined);
  // a reprint is a new print: the same safety rules as a first click
  const total = old.labelCount;
  const needs = total >= TYPED_LABELS ? "typed" : total > SAFE_LABELS ? "confirm" : null;
  if (needs && !(needs === "typed" ? confirm.confirmed === true && confirm.confirmCount === total : confirm.confirmed === true)) {
    const details: PrintConfirmation = { level: needs, labels: total, items: Math.max(1, Math.round(total / Math.max(1, old.copies))), copies: old.copies, printerName: printer.name, kindLabel: old.kind === "BOOK" ? "מדבקות ספרים" : "מדבקות מדפים ועמודות" };
    throw new AppError("CONFIRMATION_REQUIRED", `נדרש אישור להדפסת ${total} מדבקות`, details);
  }
  const job = await db.printJob.create({
    data: {
      organizationId: user.organizationId,
      printerId: printer.id,
      kind: old.kind,
      items: old.items as Prisma.InputJsonValue,
      copies: old.copies,
      labelCount: old.labelCount,
      batchLabelCount: old.labelCount,
      confirmedCount: needs ? total : null,
      summary: old.summary,
      createdById: user.userId,
    },
  });
  await audit(user, { action: "print.reprint", entityType: "settings", entityId: job.id, data: { from: id } });
  return job;
}

export async function cancelPrintJob(user: UserPrincipal, id: string) {
  const j = await getPrintJob(user.organizationId, id);
  if (j.status !== "PENDING" && j.status !== "CLAIMED") throw new AppError("CONFLICT", "אפשר לבטל רק משימה שעדיין לא נשלחה למדפסת");
  const r = await db.printJob.updateMany({ where: { id, status: { in: ["PENDING", "CLAIMED"] } }, data: { status: "CANCELLED", error: "בוטל" } });
  if (!r.count) throw new AppError("CONFLICT", "המשימה כבר נשלחה למדפסת");
  await audit(user, { action: "print.cancelled", entityType: "settings", entityId: id });
}

/* ───────────────────────── print agent API ───────────────────────── */

async function assertPrintAgent(device: DevicePrincipal) {
  const d = await db.device.findUnique({ where: { id: device.deviceId }, select: { kind: true, revokedAt: true } });
  // a dedicated print agent, or a capture station (AVOT Capture Desktop) that also runs the print service
  if (!d || d.revokedAt || (d.kind !== "PRINT" && d.kind !== "CAPTURE")) throw new AppError("FORBIDDEN", "הרכיב אינו עמדת הדפסה מורשית");
}

/** Releases claims whose agent disappeared; gives up after MAX_ATTEMPTS. */
async function requeueStale(orgId: string) {
  const cutoff = new Date(Date.now() - CLAIM_TIMEOUT_MS);
  await db.printJob.updateMany({ where: { organizationId: orgId, status: "CLAIMED", claimedAt: { lt: cutoff }, attempts: { lt: MAX_ATTEMPTS } }, data: { status: "PENDING", claimedById: null } });
  await db.printJob.updateMany({ where: { organizationId: orgId, status: "CLAIMED", claimedAt: { lt: cutoff }, attempts: { gte: MAX_ATTEMPTS } }, data: { status: "FAILED", error: "סוכן ההדפסה לא דיווח על המשימה" } });
}

/** The content of ONE real label (book / shelf / column) — the single place label content is assembled. */
export async function contentFor(orgId: string, type: "BOOK" | "LOCATION" | "ZONE", id: string): Promise<LabelContent | null> {
  const l = (await labelsFor(orgId, [{ type, id }]))[0];
  return l && l.type !== "SHIPMENT" ? l : null;
}

async function labelsFor(orgId: string, items: PrintItemRef[] | { type: "TEST"; sample?: string }[]): Promise<PrintLabel[]> {
  const out: PrintLabel[] = [];
  const refs = items as { type: string; id?: string; sample?: string; edit?: ShipmentLabelEdit }[];
  const books = await db.inventoryItem.findMany({ where: { organizationId: orgId, id: { in: refs.filter((r) => r.type === "BOOK").map((r) => r.id!) } } });
  const locs = await db.storageLocation.findMany({ where: { organizationId: orgId, id: { in: refs.filter((r) => r.type === "LOCATION").map((r) => r.id!) } }, include: locationInclude });
  const zones = await db.warehouseZone.findMany({ where: { id: { in: refs.filter((r) => r.type === "ZONE").map((r) => r.id!) }, warehouse: { organizationId: orgId } }, include: { warehouse: true } });
  const shipments = await db.shipment.findMany({ where: { organizationId: orgId, id: { in: refs.filter((r) => r.type === "SHIPMENT").map((r) => r.id!) } }, include: { items: { where: { isActive: true }, select: { purchaseId: true, inventoryItemId: true } } } });
  const houseOfCatalog = async (catalogId?: string | null) => (catalogId ? (await db.catalog.findFirst({ where: { id: catalogId, organizationId: orgId }, select: { auctionHouse: { select: { slug: true } } } }))?.auctionHouse.slug ?? null : null);
  const parcelCustomers = await db.customer.findMany({ where: { organizationId: orgId, id: { in: refs.filter((r) => r.type === "PARCEL").map((r) => r.id!) } } });
  const num = (code: string) => (/^\d+$/.test(code) ? String(Number(code)) : code);
  for (const r of refs) {
    if (r.type === "BOOK") {
      const b = books.find((x) => x.id === r.id);
      if (b) out.push({ type: "BOOK", code: b.barcode, inventoryNumber: b.inventoryNumber, title: b.title });
    } else if (r.type === "LOCATION") {
      const l = locs.find((x) => x.id === r.id);
      if (l) {
        const z = l.shelf.zone;
        out.push({
          type: "LOCATION",
          code: l.code,
          shelf: shelfDisplayName(l.shelf.code, l.shelf.name),
          path: [z.warehouse.name, z.name || `עמודה ${num(z.code)}`].join(" · "),
        });
      }
    } else if (r.type === "ZONE") {
      const z = zones.find((x) => x.id === r.id);
      if (z) out.push({ type: "ZONE", code: zoneOf(z), name: z.name || `עמודה ${num(z.code)}`, warehouse: z.warehouse.name });
    } else if (r.type === "SHIPMENT") {
      const sh = shipments.find((x) => x.id === r.id);
      if (sh) {
        const rc = sh.recipient as { name?: string; phone?: string | null; address?: string | null };
        const e = (r as { edit?: ShipmentLabelEdit }).edit ?? {};
        out.push({ type: "SHIPMENT", code: `SHP${sh.number}`, number: sh.number, recipient: e.recipient ?? rc.name ?? "", address: e.address ?? rc.address ?? "", phone: e.phone ?? rc.phone ?? "", books: sh.items.length, house: await houseOfCatalog(sh.items[0] ? (await db.purchase.findUnique({ where: { id: sh.items[0].purchaseId }, select: { catalogId: true } }))?.catalogId : null) });
      }
    } else if (r.type === "PARCEL") {
      const c = parcelCustomers.find((x) => x.id === r.id);
      if (c) {
        const a = (c.addresses as { name?: string; line1?: string; line2?: string; city?: string; state?: string; zip?: string; country?: string }[] | null)?.[0];
        const e = (r as { edit?: ShipmentLabelEdit }).edit ?? {};
        // street, then city / state / zip, then the country - one per line
        const address = a ? [[a.line1, a.line2].filter(Boolean).join(", "), [a.city, [a.state, a.zip].filter(Boolean).join(" ")].filter(Boolean).join(", "), a.country].filter(Boolean).join("\n") : "";
        out.push({ type: "SHIPMENT", code: `CUS${c.number}`, number: null, recipient: e.recipient ?? a?.name ?? c.name, address: e.address ?? address, phone: e.phone ?? c.phone ?? "", books: e.books ?? 1, house: await houseOfCatalog(e.catalogId) });
      }
    } else if (r.type === "TEST") out.push(sampleLabel(r.sample === "BOOK" || r.sample === "LOCATION" || r.sample === "ZONE" ? r.sample : "TEST"));
  }
  return out;
}

/**
 * Hands the oldest runnable job to the calling agent (null when there is none). The ZPL is rendered
 * here so layout fixes ship with the server, never with the agent.
 */
export async function claimNextPrintJob(device: DevicePrincipal) {
  await assertPrintAgent(device);
  await db.device.update({ where: { id: device.deviceId }, data: { lastSeenAt: new Date() } });
  await requeueStale(device.organizationId);
  const rows = await db.$queryRaw<{ id: string }[]>`
    UPDATE "PrintJob" SET status = 'CLAIMED', "claimedAt" = now(), "claimedById" = ${device.deviceId}::uuid, attempts = attempts + 1, "updatedAt" = now()
    WHERE id = (
      SELECT j.id FROM "PrintJob" j
      LEFT JOIN "Printer" p ON p.id = j."printerId"
      WHERE j."organizationId" = ${device.organizationId}::uuid AND j.status = 'PENDING'
        AND (p.id IS NULL OR p."agentId" IS NULL OR p."agentId" = ${device.deviceId}::uuid)
        -- a job queued while no printer was set up waits (PENDING) until a usable primary printer exists, instead of failing
        AND (p.id IS NOT NULL OR EXISTS (
          SELECT 1 FROM "Printer" pp
          WHERE pp."organizationId" = j."organizationId" AND pp."isPrimary" AND pp.active AND (pp."agentId" IS NULL OR pp."agentId" = ${device.deviceId}::uuid)))
      ORDER BY j."createdAt"
      LIMIT 1
      FOR UPDATE OF j SKIP LOCKED
    )
    RETURNING id`;
  const id = rows[0]?.id;
  if (!id) return null;
  const job = await db.printJob.findUniqueOrThrow({ where: { id }, include: { printer: true } });
  const printer = job.printer ?? (await db.printer.findFirst({ where: { organizationId: device.organizationId, isPrimary: true, active: true } }));
  if (!printer) {
    await db.printJob.update({ where: { id }, data: { status: "FAILED", error: "אין מדפסת מוגדרת למשימה" } });
    return null;
  }
  try {
    const labels = await labelsFor(job.organizationId, job.items as never);
    if (!labels.length) throw new Error("התוויות להדפסה כבר לא קיימות");
    const stock = labelStock(printer.labelSize);
    // the one calibration of the organization, applied to every label whatever path asked for it
    const profiles = await getLabelProfiles(job.organizationId);
    const head = {
      jobId: job.id,
      attempt: job.attempts,
      labelCount: job.labelCount,
      printer: { id: printer.id, name: printer.name, connection: printer.connection, host: printer.host, port: printer.port, windowsName: printer.windowsName, language: printer.language },
    };
    if (printer.language === "GDI") {
      // the Windows driver prints whatever the station draws: no printer language is assumed
      // the station only DRAWS this layout (boxes in mm); it never decides where anything goes
      const layouts = labels.map((l) => layoutFor(l, stock, profiles));
      // the logo picture travels once per job; layout items only say where it goes
      const logoVariant = layouts.flatMap((l) => l.items).map((i) => (i.kind === "image" ? (i as { logo?: string }).logo : undefined)).find(Boolean);
      const assets = layouts.some((l) => l.items.some((i) => i.kind === "image")) ? { logo: await logoPngBase64(logoVariant) } : null;
      return { ...head, format: "GDI" as const, stock, copies: job.copies, labels, layouts, assets, zpl: null as string | null };
    }
    const zpl = await renderZpl(labels, { stock, dotsPerMm: printer.dotsPerMm, copies: job.copies, profiles });
    return { ...head, format: "ZPL" as const, stock, copies: 1, labels: null as PrintLabel[] | null, layouts: null, assets: null, zpl: zpl as string | null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("print job render failed", { jobId: id, err });
    await db.printJob.update({ where: { id }, data: { status: "FAILED", error: message.slice(0, 500) } });
    return null;
  }
}

export const printReportSchema = z.object({
  status: z.enum(["SENT", "DONE", "FAILED"]),
  error: z.string().max(500).nullish(),
});

/** The agent reports what happened. Transitions only move forward, so a repeated report is harmless. */
export async function reportPrintJob(device: DevicePrincipal, jobId: string, input: z.infer<typeof printReportSchema>) {
  await assertPrintAgent(device);
  const job = await db.printJob.findFirst({ where: { id: jobId, organizationId: device.organizationId } });
  if (!job) throw notFound("משימת ההדפסה");
  const now = new Date();
  const allowed: Record<string, string[]> = { SENT: ["CLAIMED", "PENDING"], DONE: ["CLAIMED", "SENT", "PENDING"], FAILED: ["CLAIMED", "SENT", "PENDING"] };
  if (!allowed[input.status]!.includes(job.status)) return { status: job.status, ignored: true };
  const data: Prisma.PrintJobUpdateManyMutationInput =
    input.status === "SENT"
      ? { status: "SENT", sentAt: now, error: null }
      : input.status === "DONE"
        ? { status: "DONE", doneAt: now, sentAt: job.sentAt ?? now, error: null }
        : { status: "FAILED", error: input.error ?? "ההדפסה נכשלה" };
  await db.printJob.updateMany({ where: { id: jobId, status: { in: allowed[input.status] as never } }, data });
  if (job.printerId) {
    await db.printer.update({
      where: { id: job.printerId },
      data: input.status === "FAILED" ? { lastStatus: "ERROR", lastStatusAt: now, lastError: input.error ?? "ההדפסה נכשלה" } : { lastStatus: "OK", lastStatusAt: now, lastError: null },
    });
  }
  return { status: input.status, ignored: false };
}

export const printHeartbeatSchema = z.object({
  agentVersion: z.string().max(50),
  machineName: z.string().max(200).optional(),
  /** per printer the agent drives, as far as the printer can tell (host status query ~HS) */
  printers: z
    .array(z.object({ printerId: z.string().uuid(), state: z.enum(["OK", "OFFLINE", "PAPER_OUT", "HEAD_OPEN", "PAUSED", "ERROR"]), detail: z.string().max(300).nullish() }))
    .max(20)
    .default([]),
});

const STATE_TEXT: Record<string, string> = { OK: "מחוברת", OFFLINE: "לא מגיבה", PAPER_OUT: "נגמרו המדבקות", HEAD_OPEN: "מכסה פתוח", PAUSED: "מושהית", ERROR: "שגיאה" };

export async function printAgentHeartbeat(device: DevicePrincipal, hb: z.infer<typeof printHeartbeatSchema>) {
  await assertPrintAgent(device);
  await db.device.update({ where: { id: device.deviceId }, data: { agentVersion: hb.agentVersion, machineName: hb.machineName, lastSeenAt: new Date(), printStatus: hb.printers as unknown as Prisma.InputJsonValue } });
  for (const p of hb.printers) {
    await db.printer.updateMany({
      where: { id: p.printerId, organizationId: device.organizationId },
      data: { lastStatus: p.state, lastStatusAt: new Date(), lastError: p.state === "OK" ? null : (p.detail ?? STATE_TEXT[p.state]) },
    });
  }
  const printers = await db.printer.findMany({ where: { organizationId: device.organizationId, active: true, OR: [{ agentId: null }, { agentId: device.deviceId }] } });
  const mine = printers.map((p) => p.id);
  const [pending, failed] = await Promise.all([
    db.printJob.count({ where: { organizationId: device.organizationId, status: "PENDING", OR: [{ printerId: { in: mine } }, { printerId: null }] } }),
    db.printJob.count({ where: { organizationId: device.organizationId, status: "FAILED", printerId: { in: mine }, createdAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) } } }),
  ]);
  return {
    serverTime: new Date().toISOString(),
    queue: { pending, failedToday: failed },
    printers: printers.map((p) => ({ id: p.id, name: p.name, connection: p.connection, host: p.host, port: p.port, windowsName: p.windowsName, language: p.language, labelSize: p.labelSize, isPrimary: p.isPrimary })),
  };
}

export const PRINTER_STATE_TEXT = STATE_TEXT;

/* ───────────── printers defined from the station itself (AVOT Capture Desktop) ───────────── */

export const agentPrinterSchema = z.object({
  /** the printer's name in Windows — the identity of the printer on that station */
  windowsName: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(100).optional(),
  model: z.string().trim().max(100).nullish(),
  labelSize: z.enum(["50x25", "57x32", "70x40", "100x50"]).default("57x32"),
  language: z.enum(["ZPL", "GDI"]).default("GDI"),
  dotsPerMm: z.union([z.literal(8), z.literal(12)]).default(8),
  /** make it the system's primary label printer */
  primary: z.boolean().default(true),
});

/** "בוחרים את המדפסת מתוך המדפסות הזמינות ב-Windows": creates or updates the printer of this station. */
export async function upsertAgentPrinter(device: DevicePrincipal, input: z.infer<typeof agentPrinterSchema>) {
  await assertPrintAgent(device);
  const existing = await db.printer.findFirst({ where: { organizationId: device.organizationId, agentId: device.deviceId, connection: "WINDOWS", windowsName: input.windowsName } });
  const printer = await db.$transaction(async (tx) => {
    if (input.primary) await tx.printer.updateMany({ where: { organizationId: device.organizationId, isPrimary: true, id: { not: existing?.id } }, data: { isPrimary: false } });
    const data = {
      name: input.name ?? existing?.name ?? input.windowsName,
      model: input.model ?? existing?.model ?? null,
      labelSize: input.labelSize,
      language: input.language,
      dotsPerMm: input.dotsPerMm,
      isPrimary: input.primary || !!existing?.isPrimary,
      active: true,
    };
    return existing
      ? tx.printer.update({ where: { id: existing.id }, data })
      : tx.printer.create({ data: { organizationId: device.organizationId, connection: "WINDOWS", windowsName: input.windowsName, agentId: device.deviceId, ...data } });
  });
  await db.auditLog.create({ data: { organizationId: device.organizationId, deviceId: device.deviceId, action: "printer.configured_by_station", entityType: "settings", entityId: printer.id, data: { windowsName: input.windowsName, language: input.language } } });
  return { id: printer.id, name: printer.name, labelSize: printer.labelSize, language: printer.language, isPrimary: printer.isPrimary };
}

/** Test print requested from the station's own window (same queue, same path as every other job). */
export async function agentTestPrint(device: DevicePrincipal, printerId: string) {
  await assertPrintAgent(device);
  const printer = await db.printer.findFirst({ where: { id: printerId, organizationId: device.organizationId, active: true, OR: [{ agentId: device.deviceId }, { agentId: null }] } });
  if (!printer) throw notFound("המדפסת");
  const job = await db.printJob.create({
    data: { organizationId: device.organizationId, printerId: printer.id, kind: "TEST", items: [{ type: "TEST" }] as unknown as Prisma.InputJsonValue, copies: 1, labelCount: 1, summary: "הדפסת ניסיון (מהעמדה)" },
  });
  return { id: job.id };
}

/* ───────────────────────── honest job status for the UI ───────────────────────── */

const AGENT_FRESH_MS = 90 * 1000;

/**
 * What a person should read about one job. "DONE" is the only word for "printed"; a queued job says it is queued,
 * and says why it is not moving when there is no primary printer or no print agent has been seen lately.
 */
export async function describePrintJob(orgId: string, j: { id: string; status: string; printerId: string | null; attempts: number; error: string | null; sentAt: Date | null; doneAt: Date | null; labelCount: number }) {
  let waiting: "NO_PRINTER" | "NO_AGENT" | null = null;
  if (j.status === "PENDING" || j.status === "CLAIMED") {
    const printer = j.printerId ? await db.printer.findFirst({ where: { id: j.printerId, organizationId: orgId, active: true }, select: { id: true } }) : await db.printer.findFirst({ where: { organizationId: orgId, isPrimary: true, active: true }, select: { id: true } });
    if (!printer) waiting = "NO_PRINTER";
    else if (j.status === "PENDING") {
      const agent = await db.device.findFirst({ where: { organizationId: orgId, revokedAt: null, kind: { in: ["PRINT", "CAPTURE"] }, lastSeenAt: { gte: new Date(Date.now() - AGENT_FRESH_MS) } }, select: { id: true } });
      if (!agent) waiting = "NO_AGENT";
    }
  }
  return { id: j.id, status: j.status, error: j.error, attempts: j.attempts, labelCount: j.labelCount, sentAt: j.sentAt, doneAt: j.doneAt, waiting };
}

/**
 * The parcel sticker of a shipment as a PNG, drawn by the same engine that prints it, at the size of the primary printer's
 * label stock - what the person sees is what comes out of the printer.
 */
export async function shipmentLabelPng(user: UserPrincipal, shipmentId: string, edit?: ShipmentLabelEdit) {
  const sh = await db.shipment.findFirst({ where: { id: shipmentId, organizationId: user.organizationId }, select: { id: true } });
  if (!sh) throw notFound("המשלוח");
  const [label] = await labelsFor(user.organizationId, [{ type: "SHIPMENT", id: shipmentId, edit }]);
  if (!label) throw notFound("המשלוח");
  const printer = await db.printer.findFirst({ where: { organizationId: user.organizationId, isPrimary: true, active: true } });
  const stock = labelStock(printer?.labelSize);
  const layout = layoutFor(label, stock, await getLabelProfiles(user.organizationId));
  return renderLabelPng(await renderLabel(layout, printer?.dotsPerMm ?? 8), 4);
}

/** The sticker of a customer's parcel as a PNG, with no shipment behind it - nothing is created or changed. */
export async function parcelLabelPng(user: UserPrincipal, customerId: string, edit?: ShipmentLabelEdit) {
  const [label] = await labelsFor(user.organizationId, [{ type: "PARCEL", id: customerId, edit }]);
  if (!label) throw notFound("הלקוח");
  const printer = await db.printer.findFirst({ where: { organizationId: user.organizationId, isPrimary: true, active: true } });
  const stock = labelStock(printer?.labelSize);
  const layout = layoutFor(label, stock, await getLabelProfiles(user.organizationId));
  return renderLabelPng(await renderLabel(layout, printer?.dotsPerMm ?? 8), 4);
}

/** the name, phone and address a customer's sticker starts with (read only) */
export async function parcelRecipient(user: UserPrincipal, customerId: string) {
  const [label] = await labelsFor(user.organizationId, [{ type: "PARCEL", id: customerId }]);
  if (!label || label.type !== "SHIPMENT") throw notFound("הלקוח");
  return { name: label.recipient, phone: label.phone || null, address: label.address || null };
}
