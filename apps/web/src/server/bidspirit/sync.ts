import "server-only";
import { z } from "zod";
import type { Catalog, ExternalImage, ExternalLot, ExternalSale, PlatformConnection, SyncRun, SyncRunItem } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { AppError, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { asJson } from "../json";
import { log } from "../log";
import { canUser } from "../auth/permissions";
import type { UserPrincipal } from "../auth/principal";
import { enqueueJob, JobDeferred, LeaseLost } from "../jobs/queue";
import { getLotForUser } from "../services/lots";
import { movedOnLotIds } from "../services/moved-lots";
import { environmentOf, noteConnectionError, platformFor, settingsOf, writeBlockers } from "./connection";
import { describeDiff, diffPayload } from "./diff";
import { executeLot, type Approvals, type ImageRow, type LotState, type LotStore } from "./execute";
import { renderPicture } from "./images";
import { nextDirect, nextMove, type Placed } from "./reorder";
import { chooseTags } from "./tag-choice";
import { AVOT_CURRENCY, headlineInDescription, mapLot, payloadHash, type LotPayload } from "./mapper";
import { needsPerson, PlatformError, type RemoteLot, type SalesPlatform } from "./platform";
import { evaluate, lotIssues, type Issue } from "./readiness";
import { catalogContext, onPlatform } from "./sales";
import { recordPublication } from "./publication";
import { loadCatalogLots, type LoadedLot } from "./source";
import { normalizeValue, remoteChanges, verificationProblem, type Baseline } from "./verify";

/*
 * Catalog synchronization.
 *
 *  start    server-side readiness on the current data (the first upload is all or nothing), then the data of every lot
 *           is FROZEN into the run: edits made while it runs wait for the next one.
 *  run      a background job, lot by lot, each recorded. Temporary failures are retried with growing delays, a limit of
 *           the platform puts the job back in the queue, a problem with the account stops the run until a person fixes
 *           it. A crash loses nothing: the job is taken again and continues where the records say.
 *  status   a lot is "synchronized" only after it was read back and matched.
 *  auto     (auto.ts) the same run, started by the server for lots that are ready: no all-or-nothing, the approvals are
 *           given in advance. An item whose books were combined or moved on is deleted from the sale; one whose lot was
 *           only taken out is hidden. Items being combined stay as they are until the combined lot can go up, then
 *           change over in one run.
 */

export const ACTIVE_RUN = ["QUEUED", "RUNNING", "NEEDS_ATTENTION"];
const MAX_LOT_ATTEMPTS = 5;
export const backoffMs = (attempts: number) => Math.min(5 * 60_000, 5_000 * 2 ** (attempts - 1));

export const mapOptionsOf = (connection: PlatformConnection, sale: ExternalSale) => ({
  largeDisplay: settingsOf(connection).largeDisplay,
  categoryIds: new Map(((sale.categories as { id: string; name: string }[] | null) ?? []).map((c) => [c.name.trim(), c.id])),
});

export interface CurrentLot extends LoadedLot {
  payload: LotPayload;
  hash: string;
}

export async function currentLots(connection: PlatformConnection | null, sale: ExternalSale | null, organizationId: string, catalogId: string, lotIds?: string[]): Promise<CurrentLot[]> {
  const loaded = await loadCatalogLots(organizationId, catalogId, settingsOf(connection), lotIds);
  const catalog = await db.catalog.findUnique({ where: { id: catalogId }, select: { createdAt: true } });
  const shape = { headlineInDescription: !!catalog && headlineInDescription(catalog) };
  const options = sale && connection ? mapOptionsOf(connection, sale) : { largeDisplay:settingsOf(connection).largeDisplay, categoryIds: new Map<string, string>() };
  // every book goes up under its consignor's seller, as a person linked it; without one the lot is not ready
  const environment = sale?.environment ?? (connection && (connection.mode === "MOCK" || connection.baseUrl) ? environmentOf(connection) : null);
  const sellers = environment ? new Map((await db.consignorSeller.findMany({ where: { organizationId, environment } })).map((s) => [s.consignorId, s.externalSellerId])) : null;
  const withSeller = (l: LoadedLot) => {
    const consignors = [...new Set(l.facts.books.map((b) => b.consignorId))];
    if (sellers && consignors.length === 1 && consignors[0]) {
      l.source.sellerId = sellers.get(consignors[0]) ?? null;
      l.facts.unlinkedConsignor = l.source.sellerId ? null : consignors[0];
    }
    return l;
  };
  loaded.forEach(withSeller);

  // while a combined lot waits, the platform keeps its numbers: AVOT's closed-up ones are still held there
  let numbers: Map<string, string> | null = null;
  if (sale?.autoSync) {
    // (without the four large columns: this runs for every lot a run handles, and read all of them each time)
    const rows = await db.externalLot.findMany({ where: { saleId: sale.id, externalId: { not: null }, hiddenAt: null }, omit: LIGHT_ROW });
    const waiting = await waitingForCombined(catalogId, rows, loaded, async (ids) => (await loadCatalogLots(organizationId, catalogId, settingsOf(connection), ids)).map(withSeller));
    if (waiting.length) numbers = new Map(rows.flatMap((r) => (r.externalIndex ? [[r.lotId, r.externalIndex] as const] : [])));
  }
  const held = new Set(numbers?.values() ?? []);

  return loaded.map((l) => {
    const payload = mapLot(l.source, { ...options, ...shape });
    const there = numbers?.get(l.source.lotId);
    if (there) payload.fields = { ...payload.fields, itemIndex: there };
    else if (held.has(payload.fields.itemIndex!)) l.facts.numberWaits = true;
    return { ...l, payload, hash: payloadHash(payload) };
  });
}

/**
 * Uploaded items that were combined into a lot of this catalog that cannot go up yet (not approved, its cover still being
 * made...). They stay as they are until it can, so the sale never shows less than was approved.
 */
/** a row without its four large columns (what the lot was sent as, the platform's copy, the check): what the hourly look and the status line read */
export type LightExternalLot = Omit<ExternalLot, "originalSnapshot" | "syncedSnapshot" | "remoteBaseline" | "verification">;
export const LIGHT_ROW = { originalSnapshot: true, syncedSnapshot: true, remoteBaseline: true, verification: true } as const;

export async function waitingForCombined<R extends LightExternalLot>(catalogId: string, rows: R[], loaded: LoadedLot[], load: (lotIds: string[]) => Promise<LoadedLot[]>): Promise<R[]> {
  const uploaded = rows.filter((r) => r.externalId && !r.hiddenAt);
  if (!uploaded.length) return [];
  const absorbed = await db.lot.findMany({ where: { id: { in: uploaded.map((r) => r.lotId) }, mergedIntoLotId: { not: null } }, select: { id: true, mergedIntoLotId: true } });
  if (!absorbed.length) return [];
  // a book that moved to another catalog is marked the same way, but its new lot is not of this catalog
  const targets = (await db.lot.findMany({ where: { id: { in: absorbed.map((l) => l.mergedIntoLotId!) }, catalogId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true } })).map((l) => l.id);
  if (!targets.length) return [];
  const have = loaded.filter((l) => targets.includes(l.source.lotId));
  const missing = targets.filter((id) => !have.some((l) => l.source.lotId === id));
  const lots = missing.length ? [...have, ...(await load(missing))] : have;
  const notReady = new Set(lots.filter((l) => lotIssues(l, lots).some((i) => i.blocking)).map((l) => l.source.lotId));
  const waiting = new Set(absorbed.filter((l) => notReady.has(l.mergedIntoLotId!)).map((l) => l.id));
  return uploaded.filter((r) => waiting.has(r.lotId));
}

/** which lots were sent, and which of them were sent with a designed cover: answered by the database, so the large copies are not read */
export async function sentFactsOf(saleId: string) {
  const rows = await db.$queryRaw<{ lotId: string; sent: boolean; cover: boolean }[]>`
    SELECT "lotId", ("syncedSnapshot" IS NOT NULL) AS sent, COALESCE(("syncedSnapshot"->'images') @> '[{"kind":"cover"}]'::jsonb, false) AS cover
    FROM "ExternalLot" WHERE "saleId" = ${saleId}::uuid`;
  return { sent: new Set(rows.filter((r) => r.sent).map((r) => r.lotId)), cover: new Set(rows.filter((r) => r.cover).map((r) => r.lotId)) };
}

export const publishedCoverLots = (rows: ExternalLot[]) => new Set(rows.filter((r) => (r.syncedSnapshot as LotPayload | null)?.images.some((i) => i.kind === "cover")).map((r) => r.lotId));

/** Is anything different from what was last verified on the platform? */
export const isPending = (row: LightExternalLot | undefined, hash: string) => !row || !!row.hiddenAt || row.status !== "SYNCED" || row.syncedHash !== hash;

/**
 * Uploaded items whose lot was removed, moved to another catalog or merged away. A lot that ended because it was sold,
 * or not sold and its books went nowhere, is the result of the sale, not a removal, and stays.
 */
export async function goneLots<R extends LightExternalLot>(saleId: string, catalogId: string, rows: R[], canDelete = true): Promise<R[]> {
  const uploaded = rows.filter((r) => r.saleId === saleId && r.externalId);
  if (!uploaded.length) return [];
  const lots = await db.lot.findMany({ where: { id: { in: uploaded.map((r) => r.lotId) } }, select: { id: true, catalogId: true, assignmentStatus: true, commercialStatus: true, mergedIntoLotId: true } });
  const of = new Map(lots.map((l) => [l.id, l]));
  // also one marked "not sold" whose books went on to another lot: it left the catalog (a sale that took place is
  // never synchronized again, so nothing of its history is touched)
  const moved = new Set(await movedOnLotIds({ lotIds: lots.map((l) => l.id) }));
  return uploaded.filter((r) => {
    const l = of.get(r.lotId);
    // already hidden: only what is to be deleted is still to be done
    if (r.hiddenAt) return canDelete && leftForGood(l, catalogId);
    return !l || l.catalogId !== catalogId || !!l.mergedIntoLotId || moved.has(l.id) || (l.assignmentStatus !== "ACTIVE" && l.commercialStatus === "WITHDRAWN");
  });
}

/**
 * What is in the catalog in AVOT is what is on the platform: a lot that left the catalog - combined, moved to another
 * catalog, withdrawn or removed - is deleted there. Only when the platform refuses (an item with bids) is it hidden.
 */
const leftForGood = (_lot: { catalogId: string; mergedIntoLotId: string | null } | undefined, _catalogId: string) => true;

/**
 * The data is read again until nothing changed while reading it, so one frozen version is never a mix of two. Only the
 * lots being sent have to hold still: while covers are being prepared, some other lot changes every few seconds.
 */
async function freeze(connection: PlatformConnection, sale: ExternalSale, organizationId: string, catalogId: string, only?: Set<string>, read?: Set<string>): Promise<CurrentLot[]> {
  let previous = "";
  let lots: CurrentLot[] = [];
  for (let i = 0; i < 4; i++) {
    lots = await currentLots(connection, sale, organizationId, catalogId, read ? [...read] : undefined);
    const signature = lots.filter((l) => !only || only.has(l.source.lotId)).map((l) => l.hash).join("|");
    if (signature === previous) return lots;
    previous = signature;
  }
  throw new AppError("CONFLICT", "הקטלוג משתנה ללא הפסקה. נסו שוב בעוד רגע.");
}

export const startSchema = z.object({
  /** CHANGES = everything that waits (the first time: the whole catalog); LOTS = the given lots; RETRY = failed ones */
  kind: z.enum(["CHANGES", "LOTS", "RETRY"]).default("CHANGES"),
  lotIds: z.array(z.string().uuid()).max(2000).optional(),
  approvals: z
    .object({
      removeImages: z.boolean().optional(),
      overwriteRemote: z.boolean().optional(),
      adoptExisting: z.array(z.string().uuid()).max(2000).optional(),
      publishedSale: z.boolean().optional(),
    })
    .default({}),
});

export interface StartResult {
  runId: string | null;
  lots: number;
  /** lots that wait for approval or are not ready and were left out (never on the first upload) */
  skipped: Issue[];
}

export async function startSync(user: UserPrincipal, catalogId: string, raw: z.input<typeof startSchema>): Promise<StartResult> {
  if (!canUser(user, "bidspirit.sync")) throw forbidden();
  const input = startSchema.parse(raw);
  const approvals: Approvals = input.approvals;
  const risky = approvals.removeImages || approvals.overwriteRemote || approvals.adoptExisting?.length || approvals.publishedSale;
  if (risky && !canUser(user, "bidspirit.approve")) throw new AppError("FORBIDDEN", "אישור פעולה בעלת סיכון דורש הרשאה נפרדת");
  const { catalog, connection, link } = await catalogContext(user, catalogId);
  if (!connection || !link) throw new AppError("CONFLICT", "הקטלוג אינו מקושר למכירה בביטספיריט");
  const result = await queueRun({ organizationId: user.organizationId, userId: user.userId, catalog, connection, link }, input, approvals);
  if (result.runId) await audit(user, { action: "bidspirit.sync_started", entityType: "catalog", entityId: catalogId, data: { runId: result.runId, kind: result.kind, lots: result.lots, approvals: approvals as object } });
  return { runId: result.runId, lots: result.lots, skipped: result.skipped };
}

export interface RunTarget {
  organizationId: string;
  /** who the run is recorded under */
  userId: string | null;
  catalog: Pick<Catalog, "id" | "status">;
  connection: PlatformConnection;
  link: ExternalSale;
}

/**
 * Hiding (or showing again) is all that is new in a lot that is already up. It goes even while something else about the
 * lot waits for an approval or a fix: nothing else of it is different from what buyers already see.
 */
export function onlyHiddenChanged(row: Pick<ExternalLot, "externalId" | "hiddenAt" | "syncedSnapshot"> | undefined, payload: LotPayload): boolean {
  const was = row?.syncedSnapshot as LotPayload | null | undefined;
  const hidden = payload.fields.isHidden;
  if (!row?.externalId || row.hiddenAt || !was || hidden === undefined || was.fields.isHidden === hidden) return false;
  return payloadHash({ ...was, fields: { ...was.fields, isHidden: hidden } }) === payloadHash(payload);
}

/**
 * A lot that is on the platform but held back (its approval was withdrawn, a cover is being made...) still has to follow
 * AVOT's numbering: kept at its old number it holds what its neighbours need, and their moves are refused. Only its number
 * goes: what was last sent, under the new number; its text waits for the approval as before. Not when the hold is about
 * the number or the lot's place in the catalog.
 */
export function numberMoveOf(row: Pick<ExternalLot, "externalId" | "hiddenAt" | "syncedSnapshot"> | undefined, payload: LotPayload, issues: Pick<Issue, "type" | "blocking">[]): LotPayload | null {
  const was = row?.syncedSnapshot as LotPayload | null | undefined;
  const to = payload.fields.itemIndex;
  if (!row?.externalId || row.hiddenAt || !was || !to || was.fields.itemIndex === to) return null;
  if (issues.some((i) => i.blocking && (i.type === "NUMBER" || i.type === "ASSIGNMENT"))) return null;
  return { ...was, fields: { ...was.fields, itemIndex: to } };
}

/** `auto` = the server's own run: only these lots (ready ones) plus the items to hide, whatever the rest of the catalog is */
export async function queueRun(target: RunTarget, input: z.infer<typeof startSchema>, approvals: Approvals, auto?: { lotIds: string[]; hide: ExternalLot[] }): Promise<StartResult & { kind: string }> {
  const { organizationId, catalog, connection, link } = target;
  const catalogId = catalog.id;
  if (catalog.status === "ARCHIVED") throw new AppError("CONFLICT", "קטלוג שבארכיון אינו מסונכרן");
  const needed = writeBlockers(connection);
  if (approvals.removeImages) needed.push(...writeBlockers(connection, ["removeImage"]).filter((m) => !needed.includes(m)));
  if (needed.length) throw new AppError("CONFLICT", needed.join(". "));
  if (await db.syncRun.findFirst({ where: { saleId: link.id, status: { in: ACTIVE_RUN } } })) throw new AppError("CONFLICT", "כבר רץ סנכרון לקטלוג הזה", { code: "SYNC_ACTIVE" });

  const initial = !auto && !link.autoSync && !link.firstSyncCompletedAt;
  // before the first upload is complete a single lot may only be one that already went through it (a conflict or failure to resolve)
  if (initial && input.kind === "LOTS") {
    const attempted = await db.externalLot.count({ where: { saleId: link.id, lotId: { in: input.lotIds ?? [] } } });
    if (!input.lotIds?.length || attempted !== new Set(input.lotIds).size) throw new AppError("CONFLICT", "לפני סנכרון של לוט בודד יש להפעיל את ההעלאה הראשונה של הקטלוג כולו");
  }
  const wholeCatalog = initial && input.kind !== "LOTS";

  // the sale itself, as it is now
  const { platform } = platformFor(connection, { writes: false });
  const remote = await onPlatform(connection.id, () => platform.getSale(link.externalId));
  if (!remote) throw new AppError("CONFLICT", `מכירה ${link.externalId} לא נמצאה בביטספיריט`);
  if (remote.currency && remote.currency.toUpperCase() !== AVOT_CURRENCY) throw new AppError("CONFLICT", `המכירה מוגדרת במטבע ${remote.currency}, ומחירי אבות בדולר`);
  if (!remote.currency && link.currency !== AVOT_CURRENCY) throw new AppError("CONFLICT", "מטבע המכירה אינו ידוע");
  await recordPublication(catalog.id, remote.catalogPublished);
  // "published" = the catalog was published (the sale left PENDING). A sale only announced on the portal, with its catalog still
  // closed, shows nothing to buyers: no question is asked
  const published = remote.catalogPublished === true || (remote.catalogPublished === null && connection.mode === "LIVE");
  if (published && !approvals.publishedSale) {
    throw new AppError("CONFIRMATION_REQUIRED", remote.catalogPublished ? "הקטלוג כבר פורסם לציבור. כל שינוי ייראה מיד לקונים." : "לא ניתן לדעת אם הקטלוג פורסם לציבור.", { code: "PUBLISHED_SALE" });
  }
  const categories = await platform.listCategories(link.externalId).catch(() => null);
  const sale = categories ? await db.externalSale.update({ where: { id: link.id }, data: { categories: asJson(categories) } }) : link;

  const sending = auto ? new Set(auto.lotIds) : input.kind === "LOTS" ? new Set(input.lotIds ?? []) : undefined;
  // the server's own run already knows which lots it sends: only they are read
  const all = await freeze(connection, sale, organizationId, catalogId, sending, auto ? sending : undefined);
  const numbers = auto ? ((await db.lot.findMany({ where: { catalogId, organizationId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true, lotNumber: true } })).map((l) => ({ source: { lotId: l.id, lotNumber: l.lotNumber } })) as unknown as CurrentLot[]) : all;
  if (!all.length && !auto?.hide.length) throw new AppError("CONFLICT", "אין בקטלוג לוטים פעילים");
  const rows = await db.externalLot.findMany({ where: { saleId: sale.id } });
  const rowOf = new Map(rows.map((r) => [r.lotId, r]));

  let chosen: CurrentLot[];
  // the list was made a moment ago: a lot that a run which has just ended already sent is not sent again
  if (auto) chosen = all.filter((l) => auto.lotIds.includes(l.source.lotId) && isPending(rowOf.get(l.source.lotId), l.hash));
  else if (wholeCatalog) chosen = all;
  else if (input.kind === "LOTS") {
    chosen = all.filter((l) => input.lotIds?.includes(l.source.lotId));
    if (!chosen.length) throw new AppError("NOT_FOUND", "הלוט אינו פעיל בקטלוג");
  } else if (input.kind === "RETRY") chosen = all.filter((l) => ["ERROR", "CONFLICT"].includes(rowOf.get(l.source.lotId)?.status ?? ""));
  else chosen = all.filter((l) => isPending(rowOf.get(l.source.lotId), l.hash));

  const issues = (await evaluate(chosen, numbers, { publishedCover: publishedCoverLots(rows) }, { checkFiles: true })).filter((i) => i.blocking);
  // the first upload is the whole catalog or nothing; a single requested lot must be ready too
  if (issues.length && (wholeCatalog || input.kind === "LOTS")) {
    const lots = new Set(issues.map((i) => i.lotId)).size;
    throw new AppError("CONFLICT", wholeCatalog ? `ההעלאה נחסמה: ${lots} לוטים אינם מוכנים. יש לתקן את כולם.` : "הלוט אינו מוכן לסנכרון", { code: "NOT_READY", issues });
  }
  const blocked = new Set(issues.map((i) => i.lotId));
  for (const l of chosen) if (onlyHiddenChanged(rowOf.get(l.source.lotId), l.payload)) blocked.delete(l.source.lotId);
  // a held lot that is already up still moves to its new number (only that goes)
  chosen = chosen.map((l) => {
    if (!blocked.has(l.source.lotId)) return l;
    const moved = numberMoveOf(rowOf.get(l.source.lotId), l.payload, issues.filter((i) => i.lotId === l.source.lotId));
    if (!moved) return l;
    blocked.delete(l.source.lotId);
    return { ...l, payload: moved, hash: payloadHash(moved) };
  });
  chosen = chosen.filter((l) => !blocked.has(l.source.lotId));
  const hide = auto?.hide ?? [];
  const kind = auto ? "AUTO" : wholeCatalog ? "INITIAL" : input.kind;
  if (!chosen.length && !hide.length) return { runId: null, lots: 0, skipped: issues, kind };

  const run = await db
    .$transaction(async (tx) => {
      const created = await tx.syncRun.create({ data: { organizationId, saleId: sale.id, kind, approvals: asJson(approvals), createdById: target.userId } });
      // number 0: these go first, so the numbers they hold are free before other lots move into them
      for (const row of hide) {
        const last = row.syncedSnapshot as LotPayload | null;
        await tx.syncRunItem.create({ data: { runId: created.id, externalLotId: row.id, lotId: row.lotId, lotNumber: 0, title: last?.title ?? "", payload: asJson(last ?? {}), action: "HIDE", changes: asJson(["הלוט יצא מהקטלוג"]) } });
      }
      for (const l of chosen) {
        const row = await tx.externalLot.upsert({
          where: { saleId_lotId: { saleId: sale.id, lotId: l.source.lotId } },
          create: { organizationId, saleId: sale.id, lotId: l.source.lotId },
          update: { postponedHash: null },
        });
        const previous = row.syncedSnapshot as LotPayload | null;
        await tx.syncRunItem.create({
          data: { runId: created.id, externalLotId: row.id, lotId: l.source.lotId, lotNumber: l.source.lotNumber, title: l.payload.title, payload: asJson(l.payload), changes: previous ? asJson(describeDiff(diffPayload(previous, l.payload))) : Prisma.DbNull, imagesTotal: l.payload.images.length },
        });
      }
      const job = await enqueueJob({ organizationId, type: "EXTERNAL_SYNC", payload: { runId: created.id }, createdById: target.userId }, tx);
      return tx.syncRun.update({ where: { id: created.id }, data: { jobId: job.id } });
    })
    .catch((err) => {
      // the partial unique index: somebody else started one a moment ago
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new AppError("CONFLICT", "כבר רץ סנכרון לקטלוג הזה", { code: "SYNC_ACTIVE" });
      throw err;
    });
  return { runId: run.id, lots: chosen.length + hide.length, skipped: issues, kind };
}

/* ───────────── running ───────────── */

const rowToImage = (r: ExternalImage): ImageRow => ({ ...r, attachBefore: (r.attachBefore as string[] | null) ?? null });

function storeFor(externalLotId: string): LotStore {
  return {
    async save(patch) {
      await db.externalLot.update({
        where: { id: externalLotId },
        data: {
          ...(patch.externalId !== undefined ? { externalId: patch.externalId } : {}),
          ...(patch.createStartedAt !== undefined ? { createStartedAt: patch.createStartedAt } : {}),
          ...(patch.baseline !== undefined ? { remoteBaseline: patch.baseline === null ? Prisma.DbNull : asJson(patch.baseline) } : {}),
        },
      });
    },
    async addImage(row) {
      const { attachBefore, ...data } = row;
      return rowToImage(await db.externalImage.create({ data: { ...data, externalLotId, attachBefore: attachBefore ? asJson(attachBefore) : Prisma.DbNull } }));
    },
    async updateImage(id, patch) {
      const { attachBefore, id: _id, ...data } = patch;
      await db.externalImage.update({ where: { id }, data: { ...data, ...(attachBefore !== undefined ? { attachBefore: attachBefore ? asJson(attachBefore) : Prisma.DbNull } : {}) } });
    },
  };
}

type RunWithSale = SyncRun & { sale: ExternalSale & { connection: PlatformConnection } };

async function finishItem(item: SyncRunItem, data: Prisma.SyncRunItemUpdateInput) {
  await db.syncRunItem.update({ where: { id: item.id }, data: { finishedAt: new Date(), nextAttemptAt: null, ...data } });
}

async function failLot(item: SyncRunItem, error: string, errorKind: "temporary" | "manual", extra: Prisma.ExternalLotUpdateInput = {}) {
  await finishItem(item, { status: "FAILED", error, errorKind });
  await db.externalLot.update({ where: { id: item.externalLotId }, data: { status: "ERROR", lastError: error, ...extra } });
}

/** The pictures of the frozen version are still the same files: a photo replaced mid-run must not be sent as the old one. */
async function picturesUnchanged(run: RunWithSale, payload: LotPayload, catalogId: string): Promise<boolean> {
  const [now] = await currentLots(run.sale.connection, run.sale, run.organizationId, catalogId, [payload.lotId]);
  if (!now) return false;
  const fingerprints = new Map(now.payload.images.map((i) => [i.key, i.fingerprint]));
  return payload.images.every((i) => !fingerprints.has(i.key) || fingerprints.get(i.key) === i.fingerprint);
}

/** numbers from here up are where hidden items are parked, out of the catalog's way */
const PARKED_FROM = 9500;

/** The item is no longer there: AVOT forgets it, so a lot that comes back is uploaded anew. */
async function forgetItem(row: ExternalLot) {
  await db.$transaction([
    db.externalImage.updateMany({ where: { externalLotId: row.id }, data: { status: "RETIRED" } }),
    db.externalLot.update({
      where: { id: row.id },
      data: { externalId: null, externalIndex: null, hiddenAt: null, createStartedAt: null, status: "NEW", syncedHash: null, syncedSnapshot: Prisma.DbNull, remoteBaseline: Prisma.DbNull, verification: Prisma.DbNull, conflict: Prisma.DbNull, lastError: null },
    }),
    db.lot.updateMany({ where: { id: row.lotId, externalRef: row.externalId }, data: { externalRef: null } }),
  ]);
}

/**
 * The lot left the catalog. Combined or moved away: the item is deleted (when deleting was proven on this server).
 * Otherwise, or when the platform refuses to delete it: it is hidden and its number freed.
 */
async function removeItem(run: RunWithSale, item: SyncRunItem, platform: SalesPlatform, listLots: (fresh?: boolean) => Promise<RemoteLot[]>) {
  const row = await db.externalLot.findUniqueOrThrow({ where: { id: item.externalLotId } });
  const canDelete = true;
  const [still] = await goneLots(run.saleId, run.sale.catalogId, [row], canDelete);
  const remote = still ? await platform.getLot(run.sale.externalId, row.externalId!, row.externalIndex ?? undefined) : null;
  const lot = still ? await db.lot.findUnique({ where: { id: row.lotId }, select: { catalogId: true, mergedIntoLotId: true } }) : null;
  if (still && canDelete && leftForGood(lot ?? undefined, run.sale.catalogId)) {
    const deleted = !remote || (await platform.deleteLot(run.sale.externalId, remote.id).then(
      () => true,
      (err) => {
        if (err instanceof PlatformError && err.kind === "rejected") return false;
        throw err;
      },
    ));
    if (deleted) {
      if ((await listLots(true)).some((l) => l.id === row.externalId)) return failLot(item, "הפריט עדיין מופיע בביטספיריט אחרי המחיקה. בדקו שם.", "manual");
      await forgetItem(row);
      return finishItem(item, { status: remote ? "DONE" : "NOOP", externalId: row.externalId, error: null, errorKind: null, changes: asJson(["הפריט נמחק מביטספיריט"]) });
    }
    // refused (an item with bids, for one): it is hidden instead
    if (row.hiddenAt) return finishItem(item, { status: "NOOP", externalId: row.externalId, error: null, errorKind: null });
  }
  if (still && remote) {
    const taken = new Set((await listLots(true)).map((l) => Number(l.itemIndex)));
    let parked = PARKED_FROM;
    while (taken.has(parked)) parked++;
    await platform.saveLot(run.sale.externalId, { isHidden: "true", itemIndex: String(parked) }, remote);
    const back = await platform.getLot(run.sale.externalId, remote.id, String(parked));
    if (String(back?.fields.isHidden) !== "true") return failLot(item, "הפריט לא נקרא בחזרה כמוסתר. בדקו בביטספיריט.", "manual");
    await listLots(true);
    await db.externalLot.update({ where: { id: row.id }, data: { hiddenAt: new Date(), externalIndex: String(parked), syncedHash: null, status: "SYNCED", lastError: null, conflict: Prisma.DbNull, remoteBaseline: Prisma.DbNull } });
  } else if (still) {
    // already removed there by hand: nothing to hide
    await db.externalLot.update({ where: { id: row.id }, data: { hiddenAt: new Date(), syncedHash: null, status: "SYNCED", lastError: null } });
  }
  await finishItem(item, { status: still && remote ? "DONE" : "NOOP", externalId: row.externalId, error: null, errorKind: null });
}

async function syncItem(run: RunWithSale, item: SyncRunItem, platform: SalesPlatform, listLots: (fresh?: boolean) => Promise<RemoteLot[]>) {
  if (item.action === "HIDE") return removeItem(run, item, platform, listLots);
  const payload = item.payload as unknown as LotPayload;
  const row = await db.externalLot.findUniqueOrThrow({ where: { id: item.externalLotId }, include: { images: { where: { status: { not: "RETIRED" } } } } });
  const lot = await db.lot.findFirst({ where: { id: item.lotId, catalogId: run.sale.catalogId, assignmentStatus: "ACTIVE", mergedIntoLotId: null } });
  if (!lot) return failLot(item, "הלוט הוצא מהקטלוג בזמן הסנכרון", "manual");
  // a lot held back that only follows its number goes with what was last sent, pictures included: nothing of them is new, so the pictures having changed since is no reason to wait
  const was = row.syncedSnapshot as LotPayload | null;
  const to = payload.fields.itemIndex;
  const onlyItsNumber = !!was && !!to && to !== was.fields.itemIndex && payloadHash({ ...was, fields: { ...was.fields, itemIndex: to } }) === payloadHash(payload);
  if (!onlyItsNumber && !(await picturesUnchanged(run, payload, run.sale.catalogId))) return failLot(item, "תמונה של הלוט השתנתה בזמן הסנכרון. הלוט ממתין לסנכרון הבא.", "temporary");

  const active = await db.lot.findMany({ where: { catalogId: run.sale.catalogId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true } });
  const others = await db.externalLot.findMany({ where: { saleId: run.saleId, id: { not: row.id }, externalId: { not: null }, lotId: { in: active.map((l) => l.id) } }, select: { externalId: true } });
  const state: LotState = { externalId: row.externalId, createStartedAt: row.createStartedAt, baseline: (row.remoteBaseline as Baseline | null) ?? null, images: row.images.map(rowToImage) };

  let chosen: string[] = [];
  const result = await executeLot({
    platform,
    saleId: run.sale.externalId,
    payload,
    state,
    store: storeFor(row.id),
    approvals: run.approvals as Approvals,
    listLots,
    otherMapped: new Set(others.map((o) => o.externalId!)),
    render: renderPicture,
    chooseTags: async () => (chosen = await chooseTags(run.organizationId, payload)),
    unhide: !!row.hiddenAt,
    onImages: async (done) => {
      await db.syncRunItem.update({ where: { id: item.id }, data: { imagesDone: done } });
    },
  });

  if (result.outcome === "conflict") {
    await finishItem(item, { status: "CONFLICT", error: result.conflict.message, errorKind: "conflict", log: asJson(result.log) });
    await db.externalLot.update({ where: { id: row.id }, data: { status: "CONFLICT", conflict: asJson(result.conflict), lastError: result.conflict.message } });
    return;
  }
  if (result.outcome === "unverified") {
    const error = `האימות אחרי ההעלאה נכשל: ${verificationProblem(result.verification)}`;
    await failLot(item, error, "manual", { verification: asJson(result.verification) });
    await db.syncRunItem.update({ where: { id: item.id }, data: { action: result.action, externalId: result.externalId, log: asJson(result.log) } });
    return;
  }
  const now = new Date();
  // tags chosen during this run are now the books' own: the synchronized version includes them
  const published = chosen.length ? { ...payload, tags: chosen } : payload;
  await finishItem(item, { status: result.action === "NOOP" ? "NOOP" : "DONE", action: result.action, externalId: result.externalId, error: null, errorKind: null, imagesDone: payload.images.length, log: asJson(result.log) });
  await db.externalLot.update({
    where: { id: row.id },
    data: {
      status: "SYNCED",
      externalIndex: payload.fields.itemIndex,
      syncedSnapshot: asJson(published),
      syncedHash: payloadHash(published),
      syncedAt: now,
      syncedById: run.createdById,
      hiddenAt: null,
      verification: asJson(result.verification),
      conflict: Prisma.DbNull,
      lastError: null,
    },
  });
  // the first verified upload of the lot, written once (a database trigger refuses to change it)
  await db.externalLot.updateMany({
    where: { id: row.id, originalAt: null },
    data: { originalSnapshot: asJson({ ...payload, externalId: result.externalId, saleId: run.sale.externalId, environment: run.sale.environment }), originalAt: now, originalById: run.createdById },
  });
  if (run.sale.connection.mode !== "MOCK") await db.lot.update({ where: { id: item.lotId }, data: { externalRef: result.externalId } });
}

/** The whole platform catalog against what AVOT believes is there. */
async function catalogCheck(run: RunWithSale, listLots: (fresh?: boolean) => Promise<RemoteLot[]>) {
  const remote = await listLots(true);
  const active = await db.lot.findMany({ where: { catalogId: run.sale.catalogId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true } });
  const rows = await db.externalLot.findMany({ where: { saleId: run.saleId, externalId: { not: null } } });
  const mine = rows.filter((r) => active.some((l) => l.id === r.lotId));
  const ids = new Set(remote.map((l) => l.id));
  const seen = new Set<string>();
  return {
    avotLots: active.length,
    mappedLots: mine.length,
    remoteLots: remote.length,
    missingRemote: mine.filter((r) => !ids.has(r.externalId!)).map((r) => r.externalIndex),
    foreignRemote: remote.filter((l) => !rows.some((r) => r.externalId === l.id)).map((l) => l.itemIndex),
    removedInAvot: rows.filter((r) => !r.hiddenAt && !active.some((l) => l.id === r.lotId) && ids.has(r.externalId!)).map((r) => r.externalIndex),
    duplicateNumbers: [...new Set(remote.map((l) => l.itemIndex).filter((n) => (seen.has(n) ? true : (seen.add(n), false))))],
  };
}

async function closeRun(runId: string, status: string, data: Prisma.SyncRunUpdateInput = {}) {
  await db.syncRun.update({ where: { id: runId }, data: { status, finishedAt: new Date(), ...data } });
}

async function attention(run: RunWithSale, err: PlatformError) {
  await noteConnectionError(run.sale.connectionId, err);
  await db.syncRun.update({ where: { id: run.id }, data: { status: "NEEDS_ATTENTION", error: err.message } });
}

/**
 * One pass over the run. Throws JobDeferred when it has to wait (rate limit, a retry that is not due yet).
 * `alive` is the job's heartbeat: false means another worker owns the job now.
 */
export async function processRun(runId: string, alive: () => Promise<boolean> = async () => true) {
  const run = await db.syncRun.findUnique({ where: { id: runId }, include: { sale: { include: { connection: true } } } });
  if (!run || (run.status !== "QUEUED" && run.status !== "RUNNING")) return;
  await db.syncRun.update({ where: { id: run.id }, data: { status: "RUNNING", startedAt: run.startedAt ?? new Date(), error: null } });
  const blockers = writeBlockers(run.sale.connection);
  if (blockers.length) return attention(run, new PlatformError("writes_disabled", blockers.join(". ")));

  let platform: SalesPlatform;
  let cache: RemoteLot[] | null = null;
  const listLots = async (fresh?: boolean) => {
    if (!cache || fresh) cache = await platform.listLots(run.sale.externalId);
    return cache;
  };
  try {
    platform = platformFor(run.sale.connection, { writes: true }).platform;
  } catch (err) {
    if (err instanceof PlatformError) return attention(run, err);
    throw err;
  }

  // a lot that was being worked on when the process died is simply taken again
  await db.syncRunItem.updateMany({ where: { runId, status: "RUNNING" }, data: { status: "PENDING" } });
  await renumber(run, platform, listLots);
  await settleRenumbered(run, listLots);
  let placement: Placement | undefined;
  for (;;) {
    const state = await db.syncRun.findUniqueOrThrow({ where: { id: runId }, select: { cancelRequestedAt: true, status: true } });
    if (state.status !== "RUNNING") return;
    if (state.cancelRequestedAt) return closeRun(runId, "CANCELLED");
    if (!(await alive())) throw new LeaseLost();
    const due = await db.syncRunItem.findMany({ where: { runId, status: "PENDING", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] }, orderBy: { lotNumber: "asc" }, select: { id: true, lotNumber: true, externalLotId: true, action: true } });
    if (!due.length) break;
    // the lot whose number is free goes first, and the number it leaves frees the next: lots that moved around in one go
    // then each find their number empty (a number that is still held is refused by the platform)
    placement ??= await Placement.read(run.id, listLots);
    const next = placement.pick(due) ?? due[0]!;
    const item = await db.syncRunItem.findUniqueOrThrow({ where: { id: next.id } });
    await db.syncRunItem.update({ where: { id: item.id }, data: { status: "RUNNING" } });
    try {
      await syncItem(run, item, platform, listLots);
      await placement.settle(item);
    } catch (err) {
      if (err instanceof PlatformError && needsPerson(err)) {
        await db.syncRunItem.update({ where: { id: item.id }, data: { status: "PENDING", error: err.message, errorKind: "auth" } });
        return attention(run, err);
      }
      if (err instanceof PlatformError && err.kind === "rate_limit") {
        await db.syncRunItem.update({ where: { id: item.id }, data: { status: "PENDING" } });
        throw new JobDeferred(err.opts.retryAfterMs ?? 60_000, "ביטספיריט מגביל את קצב הבקשות. הסנכרון ימשיך מעצמו.");
      }
      const message = err instanceof PlatformError ? err.message : "תקלה פנימית בעיבוד הלוט";
      if (!(err instanceof PlatformError)) log.error("bidspirit lot sync failed", { runId, lotId: item.lotId, err });
      const attempts = item.attempts + 1;
      if (err instanceof PlatformError && err.kind === "temporary" && attempts < MAX_LOT_ATTEMPTS) {
        await db.syncRunItem.update({ where: { id: item.id }, data: { status: "PENDING", attempts, error: message, errorKind: "temporary", nextAttemptAt: new Date(Date.now() + backoffMs(attempts)) } });
      } else {
        await db.syncRunItem.update({ where: { id: item.id }, data: { attempts } });
        await failLot(item, message, err instanceof PlatformError && err.kind === "temporary" ? "temporary" : "manual");
      }
    }
  }

  const later = await db.syncRunItem.findFirst({ where: { runId, status: "PENDING" }, orderBy: { nextAttemptAt: "asc" } });
  if (later) throw new JobDeferred(Math.max(1000, (later.nextAttemptAt?.getTime() ?? Date.now()) - Date.now()), "ממתין לניסיון חוזר");

  const items = await db.syncRunItem.findMany({ where: { runId }, select: { status: true } });
  const ok = items.filter((i) => i.status === "DONE" || i.status === "NOOP").length;
  let summary: Prisma.InputJsonValue | undefined;
  try {
    summary = asJson(await catalogCheck(run, listLots));
  } catch (err) {
    summary = asJson({ error: err instanceof Error ? err.message : "לא ניתן לקרוא את הקטלוג" });
  }
  const status = ok === items.length ? "SUCCEEDED" : ok === 0 ? "FAILED" : "PARTIAL";
  // first, so that nobody reading a finished run sees the catalog as not uploaded yet
  await markFirstSync(run.sale);
  await closeRun(runId, status, { summary });
}

/**
 * Who holds which number on the platform during one run, kept up to date by hand after every lot, so the next lot can be
 * chosen without another reading. Only the order of the run depends on it: a wrong guess changes nothing worse than
 * the order (the platform has the last word).
 */
export class Placement {
  private constructor(private held: Map<number, string>, private placeOf: Map<string, number>, private idOf: Map<string, string | null>) {}

  static async read(runId: string, listLots: (fresh?: boolean) => Promise<RemoteLot[]>) {
    const held = new Map<number, string>();
    const placeOf = new Map<string, number>();
    for (const l of await listLots()) {
      const n = Number(l.itemIndex);
      if (Number.isInteger(n)) {
        held.set(n, l.id);
        placeOf.set(l.id, n);
      }
    }
    const items = await db.syncRunItem.findMany({ where: { runId, status: "PENDING" }, select: { externalLotId: true } });
    const rows = await db.externalLot.findMany({ where: { id: { in: items.map((i) => i.externalLotId) } }, select: { id: true, externalId: true } });
    return new Placement(held, placeOf, new Map(rows.map((r) => [r.id, r.externalId])));
  }

  /** the first of the items (listed by number) whose number is free, or one that holds its own; null when every number is held */
  pick<T extends { lotNumber: number; externalLotId: string; action: string | null }>(due: T[]) {
    return due.find((d) => {
      if (d.action === "HIDE" || !(d.lotNumber > 0)) return true;
      const holder = this.held.get(d.lotNumber);
      return !holder || holder === this.idOf.get(d.externalLotId);
    });
  }

  /** after a lot was dealt with: the number it left is free, the number it took is held */
  async settle(item: { id: string; lotNumber: number; externalLotId: string; action: string | null }) {
    const done = await db.syncRunItem.findUnique({ where: { id: item.id }, select: { status: true, externalId: true } });
    if (!done || (done.status !== "DONE" && done.status !== "NOOP")) return;
    const id = done.externalId ?? this.idOf.get(item.externalLotId);
    if (!id) return;
    const was = this.placeOf.get(id);
    if (was !== undefined && this.held.get(was) === id) this.held.delete(was);
    this.idOf.set(item.externalLotId, id);
    if (item.action === "HIDE" || !(item.lotNumber > 0)) {
      this.placeOf.delete(id);
      return;
    }
    this.held.set(item.lotNumber, id);
    this.placeOf.set(id, item.lotNumber);
  }
}

/**
 * Lots whose ONLY change is their number (or nothing at all), and that already stand at it on the platform (the move did
 * it), are confirmed together from one reading of the sale: moving one lot far is then seconds, not a reading of every lot
 * it passed. A lot with any other change waits its turn and goes the ordinary way, alone; so does a number not where it
 * should be.
 */
async function settleRenumbered(run: RunWithSale, listLots: (fresh?: boolean) => Promise<RemoteLot[]>) {
  const items = await db.syncRunItem.findMany({ where: { runId: run.id, status: "PENDING", attempts: 0, OR: [{ action: null }, { action: { not: "HIDE" } }] } });
  if (!items.length) return;
  const rows = await db.externalLot.findMany({ where: { id: { in: items.map((i) => i.externalLotId) }, externalId: { not: null }, hiddenAt: null, status: "SYNCED" } });
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const onlyNumber = items.flatMap((item) => {
    const row = rowOf.get(item.externalLotId);
    const payload = item.payload as unknown as LotPayload;
    const was = row?.syncedSnapshot as LotPayload | null | undefined;
    const number = payload.fields.itemIndex;
    // (a lot whose record already has this number is settled too: nothing at all differs, and reading it lot by lot would find nothing)
    if (!row || !was || !number) return [];
    const same = payloadHash({ ...was, fields: { ...was.fields, itemIndex: number } }) === payloadHash(payload);
    return same ? [{ item, row, payload, number }] : [];
  });
  if (!onlyNumber.length) return;
  let remote: RemoteLot[];
  try {
    remote = await listLots(true);
  } catch (err) {
    // the ordinary way reports what is wrong
    if (err instanceof PlatformError) return;
    throw err;
  }
  const count = new Map<number, number>();
  for (const l of remote) count.set(Number(l.itemIndex), (count.get(Number(l.itemIndex)) ?? 0) + 1);
  const at = new Map(remote.map((l) => [l.id, Number(l.itemIndex)]));
  const active = new Set((await db.lot.findMany({ where: { catalogId: run.sale.catalogId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true } })).map((l) => l.id));
  for (const { item, row, payload, number } of onlyNumber) {
    if (!active.has(item.lotId) || at.get(row.externalId!) !== Number(number) || count.get(Number(number)) !== 1) continue;
    const baseline = row.remoteBaseline as Baseline | null;
    await db.externalLot.update({
      where: { id: row.id },
      data: {
        externalIndex: number,
        syncedSnapshot: asJson(payload),
        syncedHash: payloadHash(payload),
        syncedAt: new Date(),
        syncedById: run.createdById,
        // the new number is ours: the next change must not take it for one made on the platform
        ...(baseline ? { remoteBaseline: asJson({ ...baseline, fields: { ...baseline.fields, itemIndex: normalizeValue("itemIndex", number) } }) } : {}),
        postponedHash: null,
        lastError: null,
      },
    });
    await finishItem(item, { status: "NOOP", action: "NOOP", externalId: row.externalId, error: null, errorKind: null, imagesDone: payload.images.length });
  }
}

/**
 * Lots that got new numbers in AVOT (one dragged to another place, one taken out) are renumbered with the platform's own
 * "move" before they are saved: usually a single request, and no lot ever asks for a number its neighbour still holds.
 * Whatever this cannot do is left to the ordinary save, which reports it as before.
 */
async function renumber(run: RunWithSale, platform: SalesPlatform, listLots: (fresh?: boolean) => Promise<RemoteLot[]>) {
  try {
    const items = await db.syncRunItem.findMany({ where: { runId: run.id, status: "PENDING", OR: [{ action: null }, { action: { not: "HIDE" } }] }, select: { externalLotId: true, payload: true } });
    if (!items.length) return;
    const rows = await db.externalLot.findMany({ where: { id: { in: items.map((i) => i.externalLotId) }, externalId: { not: null }, hiddenAt: null }, select: { id: true, externalId: true } });
    const idOf = new Map(rows.map((r) => [r.id, r.externalId!]));
    const wanted = new Map<string, number>();
    for (const item of items) {
      const id = idOf.get(item.externalLotId);
      const n = Number((item.payload as unknown as LotPayload | null)?.fields?.itemIndex);
      if (id && Number.isInteger(n) && n > 0) wanted.set(id, n);
    }
    if (!wanted.size) return;
    const remote = await listLots(true);
    const mine: Placed[] = remote.flatMap((l) => (wanted.has(l.id) && Number.isInteger(Number(l.itemIndex)) ? [{ id: l.id, current: Number(l.itemIndex), desired: wanted.get(l.id)! }] : []));
    const others = remote.filter((l) => !wanted.has(l.id)).map((l) => Number(l.itemIndex));
    if (!mine.some((l) => l.current !== l.desired)) return;
    let moves = 0;
    for (let guard = 0; guard < mine.length + 5; guard++) {
      const move = nextMove(mine, others);
      if (!move) break;
      const changed = await platform.moveLot(run.sale.externalId, move.id, move.to);
      moves++;
      const at = mine.find((l) => l.id === move.id)!;
      at.current = move.to;
      // the platform says which lots moved with it; a lot of this run is updated, anything else it names is not ours to move
      for (const [id, n] of Object.entries(changed)) {
        const lot = mine.find((l) => l.id === id);
        if (lot && Number.isInteger(Number(n))) lot.current = Number(n);
      }
    }
    // what is left (lots that only swap or rotate numbers among themselves with strangers between): single saves, one lot
    // stepping out to a parking number to open a cycle. Every step is read back from the platform's own answer below.
    let saves = 0;
    const byId = new Map(remote.map((l) => [l.id, l]));
    for (let guard = 0; guard < mine.length * 2 + 5; guard++) {
      const step = nextDirect(mine, others, PARKED_FROM);
      if (!step) break;
      const lot = byId.get(step.id)!;
      await platform.saveLot(run.sale.externalId, { itemIndex: String(step.to) }, lot);
      saves++;
      mine.find((l) => l.id === step.id)!.current = step.to;
    }
    if (moves || saves) log.info("bidspirit renumbered", { runId: run.id, moves, saves });
    await listLots(true);
  } catch (err) {
    // a failed move changes nothing that matters: the lots are saved the ordinary way, and their errors are shown as usual
    if (!(err instanceof PlatformError)) log.error("bidspirit renumbering failed", { runId: run.id, err });
  }
}

/** "the catalog was uploaded" only when every active lot is verified on the platform */
async function markFirstSync(sale: ExternalSale) {
  if (sale.firstSyncCompletedAt) return;
  const active = await db.lot.findMany({ where: { catalogId: sale.catalogId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true } });
  const synced = await db.externalLot.count({ where: { saleId: sale.id, lotId: { in: active.map((l) => l.id) }, syncedAt: { not: null }, status: "SYNCED" } });
  if (active.length && synced === active.length) await db.externalSale.updateMany({ where: { id: sale.id, firstSyncCompletedAt: null }, data: { firstSyncCompletedAt: new Date() } });
}

/** The background job gave up (repeated crashes): the run is closed, what was done stays recorded. */
export async function failRun(runId: string, error: string) {
  const run = await db.syncRun.findUnique({ where: { id: runId } });
  if (!run || !ACTIVE_RUN.includes(run.status)) return;
  await db.syncRunItem.updateMany({ where: { runId, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED", error, errorKind: "temporary", finishedAt: new Date() } });
  await closeRun(runId, "FAILED", { error });
}

/** A run whose job disappeared (deleted queue row, interrupted deploy) is queued again. */
export async function recoverSyncRuns() {
  const runs = await db.syncRun.findMany({ where: { status: { in: ["QUEUED", "RUNNING"] }, createdAt: { lt: new Date(Date.now() - 60_000) } }, take: 20 });
  for (const run of runs) {
    const job = run.jobId ? await db.job.findUnique({ where: { id: run.jobId }, select: { status: true } }) : null;
    if (job && (job.status === "QUEUED" || job.status === "RUNNING")) continue;
    const next = await enqueueJob({ organizationId: run.organizationId, type: "EXTERNAL_SYNC", payload: { runId: run.id } });
    await db.syncRun.update({ where: { id: run.id }, data: { jobId: next.id } });
  }
}

async function runForUser(user: UserPrincipal, runId: string) {
  const run = await db.syncRun.findFirst({ where: { id: runId, organizationId: user.organizationId }, include: { sale: true } });
  if (!run) throw notFound("הסנכרון");
  await catalogContext(user, run.sale.catalogId);
  return run;
}

/** After the connection was fixed (new password, verification code): continue from where it stopped. */
export async function resumeRun(user: UserPrincipal, runId: string) {
  if (!canUser(user, "bidspirit.sync")) throw forbidden();
  const run = await runForUser(user, runId);
  if (run.status !== "NEEDS_ATTENTION") throw new AppError("CONFLICT", "הסנכרון אינו ממתין לטיפול");
  const job = await enqueueJob({ organizationId: run.organizationId, type: "EXTERNAL_SYNC", payload: { runId }, createdById: user.userId });
  await db.syncRun.update({ where: { id: runId }, data: { status: "QUEUED", jobId: job.id, error: null } });
  await audit(user, { action: "bidspirit.sync_resumed", entityType: "catalog", entityId: run.sale.catalogId, data: { runId } });
}

export async function cancelRun(user: UserPrincipal, runId: string) {
  if (!canUser(user, "bidspirit.sync")) throw forbidden();
  const run = await runForUser(user, runId);
  if (!ACTIVE_RUN.includes(run.status)) throw new AppError("CONFLICT", "הסנכרון כבר הסתיים");
  await db.syncRun.update({ where: { id: runId }, data: { cancelRequestedAt: new Date() } });
  // a running job stops between lots; a waiting one has nothing to stop
  if (run.status !== "RUNNING") await closeRun(runId, "CANCELLED");
  await audit(user, { action: "bidspirit.sync_cancelled", entityType: "catalog", entityId: run.sale.catalogId, data: { runId } });
}

/** "בדיקת הבדלים" against the platform itself: reads only, marks lots that were changed there. */
export async function checkRemote(user: UserPrincipal, catalogId: string) {
  const { connection, link } = await catalogContext(user, catalogId);
  if (!connection || !link) throw new AppError("CONFLICT", "הקטלוג אינו מקושר למכירה");
  const { platform } = platformFor(connection, { writes: false });
  const rows = await db.externalLot.findMany({ where: { saleId: link.id, externalId: { not: null }, status: { in: ["SYNCED", "CONFLICT"] }, syncedAt: { not: null } } });
  let changed = 0;
  await onPlatform(connection.id, async () => {
    for (const row of rows) {
      const remote = await platform.getLot(link.externalId, row.externalId!, row.externalIndex ?? undefined);
      const changes = remote && row.remoteBaseline ? remoteChanges(row.remoteBaseline as unknown as Baseline, remote) : [];
      if (!remote || changes.length) {
        changed++;
        const message = remote ? `הפריט שונה ישירות בביטספיריט: ${changes.map((c) => c.label).join(", ")}` : "הפריט כבר לא קיים בביטספיריט";
        await db.externalLot.update({ where: { id: row.id }, data: { status: "CONFLICT", lastError: message, conflict: asJson({ kind: remote ? "remote_changed" : "remote_missing", message, changes, externalId: row.externalId }) } });
      } else if (row.status === "CONFLICT" && (row.conflict as { kind?: string } | null)?.kind?.startsWith("remote_")) {
        await db.externalLot.update({ where: { id: row.id }, data: { status: "SYNCED", lastError: null, conflict: Prisma.DbNull } });
      }
    }
  });
  await db.externalSale.update({ where: { id: link.id }, data: { lastCheckedAt: new Date() } });
  await audit(user, { action: "bidspirit.remote_checked", entityType: "catalog", entityId: catalogId, data: { checked: rows.length, changed } });
  return { checked: rows.length, changed };
}

export async function postponeLot(user: UserPrincipal, lotId: string, hash: string) {
  await getLotForUser(user, lotId);
  const rows = await db.externalLot.findMany({ where: { lotId, organizationId: user.organizationId } });
  if (!rows.length) throw notFound("הלוט בביטספיריט");
  await db.externalLot.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { postponedHash: hash } });
}
