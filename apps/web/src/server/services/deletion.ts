import { CATALOG_FROZEN_MESSAGE, catalogIsFrozen } from "./consignor-sale-state";
import "server-only";
import { z } from "zod";
import type { Job, Prisma } from "@prisma/client";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import { log } from "../log";
import { keys as storageKeys, storage } from "../storage";
import type { UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { syncItemCommercial } from "./assignments";
import { compactLotNumbers } from "./lot-members";

/*
 * Deletion — books (with every stored file) and catalogs (books stay).
 *
 * Books:   delete   → blockers checked, the book is marked "deletion requested" (hidden from everyday
 *                     work, taken out of its catalogs) and waits in the recycle bin: its rows and files stay
 *                     untouched for BIN_RETENTION_DAYS, and "restore" simply clears the mark;
 *          purge    → after the wait (the worker's sweep) or at once by an admin: one DELETE_ITEMS job;
 *          job      → collects every storage key of the book's photos, deletes the objects (idempotent,
 *                     retried by the job worker with backoff), and only after ALL files of a book are gone
 *                     removes its rows in an explicit order (no reliance on cascades);
 *          failure  → the book stays hidden with the job in FAILED/QUEUED; from the moment a purge job exists
 *                     the book can no longer be restored (its files may already be gone).
 * Catalogs: the catalog and its assignments are removed; the books, their photos and location stay.
 *          Sold outcomes and open pick tasks are handled explicitly (see deleteCatalogRows).
 */

/** How long a deleted book waits in the recycle bin before its files and rows are really removed. */
export const BIN_RETENTION_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export const deleteRequestSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) });

/* ───────────────────────── books ───────────────────────── */

export interface ItemDeletePreview {
  deletable: { id: string; inventoryNumber: string; title: string }[];
  blocked: { id: string; inventoryNumber: string; title: string; reason: string }[];
  photos: number;
  files: number;
  catalogAssignments: number;
  soldAssignments: number;
  retentionDays: number;
}

export async function previewDeleteItems(user: UserPrincipal, ids: string[]): Promise<ItemDeletePreview> {
  const items = await db.inventoryItem.findMany({
    where: { organizationId: user.organizationId, id: { in: ids } },
    select: {
      id: true,
      inventoryNumber: true,
      title: true,
      physicalStatus: true,
      commercialStatus: true,
      deletionRequestedAt: true,
      pickTasks: { where: { status: { in: ["OPEN", "PICKED", "PACKED"] } }, select: { id: true } },
      // a book of an active combined lot cannot be deleted from under it
      lotMemberships: { where: { isActive: true, removedAt: null }, select: { lot: { select: { lotNumber: true, _count: { select: { members: { where: { removedAt: null } } } } } } } },
    },
  });
  if (items.length !== new Set(ids).size) throw notFound("חלק מהספרים");
  const deletable: ItemDeletePreview["deletable"] = [];
  const blocked: ItemDeletePreview["blocked"] = [];
  for (const i of items) {
    const base = { id: i.id, inventoryNumber: i.inventoryNumber, title: i.title };
    if (i.deletionRequestedAt) blocked.push({ ...base, reason: "המחיקה כבר בתהליך" });
    else if (i.lotMemberships.some((m) => m.lot._count.members > 1)) blocked.push({ ...base, reason: `הספר נמצא בלוט משולב (פריט ${i.lotMemberships.find((m) => m.lot._count.members > 1)!.lot.lotNumber}) - הסירו אותו מהלוט או פרקו את הלוט קודם` });
    else if (i.pickTasks.length) blocked.push({ ...base, reason: "יש משימת ליקוט פעילה — סיימו או בטלו אותה קודם" });
    else if (i.commercialStatus === "SOLD" && i.physicalStatus !== "SHIPPED") blocked.push({ ...base, reason: "הספר נמכר וטרם נשלח" });
    else deletable.push(base);
  }
  const ok = deletable.map((d) => d.id);
  const [photos, files, lots, sold] = await Promise.all([
    db.photoAsset.count({ where: { inventoryItemId: { in: ok } } }),
    db.photoFile.count({ where: { asset: { inventoryItemId: { in: ok } } } }),
    db.lot.count({ where: { members: { some: { inventoryItemId: { in: ok } } } } }),
    db.lot.count({ where: { members: { some: { inventoryItemId: { in: ok } } }, commercialStatus: "SOLD" } }),
  ]);
  return { deletable, blocked, photos, files, catalogAssignments: lots, soldAssignments: sold, retentionDays: BIN_RETENTION_DAYS };
}

/**
 * Moves the books to the recycle bin: hidden from everyday work and taken out of their catalogs at once, nothing else
 * is touched. Returns at once; the real deletion happens only after BIN_RETENTION_DAYS (or by `purgeBooksNow`).
 */
export async function moveBooksToBin(user: UserPrincipal, ids: string[]) {
  const preview = await previewDeleteItems(user, ids);
  const ok = preview.deletable.map((d) => d.id);
  if (!ok.length) throw new AppError("CONFLICT", preview.blocked[0]?.reason ?? "אין ספרים למחיקה");
  const now = new Date();
  await db.$transaction(
    async (tx) => {
      // re-check inside the transaction: only books not yet marked are taken
      const marked = await tx.inventoryItem.updateMany({
        where: { organizationId: user.organizationId, id: { in: ok }, deletionRequestedAt: null },
        data: { deletionRequestedAt: now, deletionRequestedById: user.userId },
      });
      if (marked.count !== ok.length) throw new AppError("CONFLICT", "חלק מהספרים כבר נמצאים במחיקה");
      // a book in the bin is in no catalog: its assignments are removed now (a sold one stays as the record of the sale)
      const lots = await tx.lot.findMany({
        where: { organizationId: user.organizationId, commercialStatus: { not: "SOLD" }, members: { some: { inventoryItemId: { in: ok } } } },
        select: { id: true, catalogId: true },
      });
      if (lots.length) {
        await tx.lotAiRun.deleteMany({ where: { lotId: { in: lots.map((l) => l.id) } } });
        await tx.lot.deleteMany({ where: { id: { in: lots.map((l) => l.id) } } });
        for (const catalogId of new Set(lots.map((l) => l.catalogId))) await compactLotNumbers(tx, catalogId);
      }
      for (const itemId of ok) await syncItemCommercial(tx, user, itemId, { reason: "הספר הועבר לסל המחזור" });
      await tx.auditLog.createMany({
        data: ok.map((itemId) => ({
          organizationId: user.organizationId,
          userId: user.userId,
          action: "inventory.moved_to_bin",
          entityType: "inventory",
          entityId: itemId,
          inventoryItemId: itemId,
          data: { until: new Date(now.getTime() + BIN_RETENTION_DAYS * DAY_MS).toISOString() } as Prisma.InputJsonValue,
        })),
      });
    },
    { timeout: 60_000 },
  );
  return { requested: ok.length, blocked: preview.blocked, retentionDays: BIN_RETENTION_DAYS };
}

/** Books whose purge job exists and is not finished: their files may already be gone, so they cannot be restored. */
async function booksBeingPurged(orgId: string, statuses: ("QUEUED" | "RUNNING" | "FAILED")[]) {
  const jobs = await db.job.findMany({ where: { organizationId: orgId, type: "DELETE_ITEMS", status: { in: statuses } }, select: { payload: true } });
  return new Set(jobs.flatMap((j) => (j.payload as { itemIds?: string[] }).itemIds ?? []));
}

export interface BinBook {
  id: string;
  inventoryNumber: string;
  title: string;
  consignor: string | null;
  photos: number;
  deletedAt: string;
  deletedBy: string | null;
  /** when the sweep removes it for good */
  purgeAt: string;
  daysLeft: number;
  /** a purge job already exists: no restore any more */
  purging: boolean;
}

/** The recycle bin of the organization, oldest first (the next to be removed on top). */
export async function listBin(user: UserPrincipal): Promise<BinBook[]> {
  const items = await db.inventoryItem.findMany({
    where: { organizationId: user.organizationId, deletionRequestedAt: { not: null } },
    select: { id: true, inventoryNumber: true, title: true, photoCount: true, deletionRequestedAt: true, deletionRequestedById: true, consignor: { select: { name: true } } },
    orderBy: { deletionRequestedAt: "asc" },
    take: 1000,
  });
  const [purging, users] = await Promise.all([
    booksBeingPurged(user.organizationId, ["QUEUED", "RUNNING", "FAILED"]),
    db.user.findMany({ where: { id: { in: [...new Set(items.map((i) => i.deletionRequestedById).filter((x): x is string => !!x))] } }, select: { id: true, name: true } }),
  ]);
  const names = new Map(users.map((u) => [u.id, u.name]));
  const now = Date.now();
  return items.map((i) => {
    const at = i.deletionRequestedAt!;
    const purgeAt = new Date(at.getTime() + BIN_RETENTION_DAYS * DAY_MS);
    return {
      id: i.id,
      inventoryNumber: i.inventoryNumber,
      title: i.title,
      consignor: i.consignor?.name ?? null,
      photos: i.photoCount,
      deletedAt: at.toISOString(),
      deletedBy: i.deletionRequestedById ? (names.get(i.deletionRequestedById) ?? null) : null,
      purgeAt: purgeAt.toISOString(),
      daysLeft: Math.max(0, Math.ceil((purgeAt.getTime() - now) / DAY_MS)),
      purging: purging.has(i.id),
    };
  });
}

/** Takes books out of the bin exactly as they were (rows and files were never touched). They return to the inventory, not to a catalog. */
export async function restoreBooks(user: UserPrincipal, ids: string[]) {
  const purging = await booksBeingPurged(user.organizationId, ["QUEUED", "RUNNING", "FAILED"]);
  const items = await db.inventoryItem.findMany({
    where: { organizationId: user.organizationId, id: { in: ids }, deletionRequestedAt: { not: null } },
    select: { id: true, inventoryNumber: true },
  });
  const restorable = items.filter((i) => !purging.has(i.id));
  const failed = [
    ...items.filter((i) => purging.has(i.id)).map((i) => ({ id: i.id, message: `${i.inventoryNumber}: המחיקה הסופית כבר התחילה — אי אפשר לשחזר` })),
    ...ids.filter((id) => !items.some((i) => i.id === id)).map((id) => ({ id, message: "הספר אינו בסל המחזור" })),
  ];
  if (restorable.length) {
    await db.$transaction(async (tx) => {
      await tx.inventoryItem.updateMany({ where: { id: { in: restorable.map((i) => i.id) }, organizationId: user.organizationId }, data: { deletionRequestedAt: null, deletionRequestedById: null } });
      await tx.auditLog.createMany({
        data: restorable.map((i) => ({ organizationId: user.organizationId, userId: user.userId, action: "inventory.restored_from_bin", entityType: "inventory", entityId: i.id, inventoryItemId: i.id })),
      });
    });
  }
  return { restored: restorable.length, failed };
}

/** Removes books of the bin for good now (admin only): one DELETE_ITEMS job, as when the wait is over. */
export async function purgeBooksNow(user: UserPrincipal, ids: string[]) {
  const items = await db.inventoryItem.findMany({ where: { organizationId: user.organizationId, id: { in: ids }, deletionRequestedAt: { not: null } }, select: { id: true } });
  const covered = await booksBeingPurged(user.organizationId, ["QUEUED", "RUNNING"]);
  const todo = items.map((i) => i.id).filter((id) => !covered.has(id));
  if (!todo.length) throw new AppError("CONFLICT", "אין ספרים בסל המחזור למחיקה");
  const job = await db.job.create({
    data: { organizationId: user.organizationId, type: "DELETE_ITEMS", payload: { itemIds: todo } as Prisma.InputJsonValue, progressTotal: todo.length, createdById: user.userId },
  });
  await audit(user, { action: "inventory.delete_requested", entityType: "inventory", entityId: job.id, data: { count: todo.length, jobId: job.id } });
  return { jobId: job.id, requested: todo.length };
}

/** Every storage key that belongs to a book's photos. */
async function storageKeysOf(itemId: string) {
  const assets = await db.photoAsset.findMany({
    where: { inventoryItemId: itemId },
    select: { id: true, organizationId: true, captureId: true, thumbKey: true, previewKey: true, processedKey: true, files: { select: { storageKey: true } } },
  });
  // server-made close-ups and designed covers are copies of the photos too
  const [crops, designs] = await Promise.all([
    db.itemCrop.findMany({ where: { inventoryItemId: itemId }, select: { storageKey: true, thumbKey: true } }),
    db.itemDesign.findMany({ where: { inventoryItemId: itemId }, select: { previewKey: true, finalKey: true, renders: { select: { storageKey: true } } } }),
  ]);
  const keys = new Set<string>();
  for (const a of assets) {
    for (const f of a.files) keys.add(f.storageKey);
    for (const k of [a.thumbKey, a.previewKey, a.processedKey]) if (k) keys.add(k);
  }
  for (const c of crops) for (const k of [c.storageKey, c.thumbKey]) keys.add(k);
  for (const d of designs) for (const k of [d.previewKey, d.finalKey, ...d.renders.map((r) => r.storageKey)]) if (k) keys.add(k);
  // caches that may or may not exist: deleted with the book, not counted as its files
  const caches = assets.flatMap((a) => [storageKeys.cutout(a.organizationId, a.id), storageKeys.cutoutStamp(a.organizationId, a.id)]);
  for (const d of designs) for (const k of [d.previewKey, d.finalKey, ...d.renders.map((r) => r.storageKey)]) if (k) caches.push(storageKeys.designThumb(k), storageKeys.designScreen(k));
  return { keys: [...keys], caches, captureIds: assets.map((a) => a.captureId) };
}

async function deleteOneItem(job: Job, itemId: string) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: job.organizationId } });
  if (!item) return { files: 0, done: true }; // already gone — a retry after the rows were removed
  if (!item.deletionRequestedAt) throw new AppError("CONFLICT", `הספר ${item.inventoryNumber} אינו מסומן למחיקה`);
  const { keys, caches, captureIds } = await storageKeysOf(itemId);
  const store = storage();
  const failures: string[] = [];
  for (const key of [...keys, ...caches]) {
    try {
      await store.delete(key);
    } catch (err) {
      failures.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures.length) throw new Error(`נכשלה מחיקת ${failures.length} קבצים של ${item.inventoryNumber} (${failures[0]})`);

  // export ZIPs that contain this book's photos are copies too
  const exports = await db.job.findMany({ where: { organizationId: job.organizationId, type: "EXPORT_ZIP", resultKey: { not: null }, payload: { path: ["inventoryItemId"], equals: itemId } }, select: { id: true, resultKey: true } });
  for (const e of exports) {
    await store.delete(e.resultKey!).catch(() => undefined);
    await db.job.update({ where: { id: e.id }, data: { resultKey: null } });
  }

  await db.$transaction(
    async (tx) => {
      await tx.pickTask.deleteMany({ where: { inventoryItemId: itemId } });
      await tx.stockCountEntry.deleteMany({ where: { inventoryItemId: itemId } });
      await tx.captureSession.updateMany({ where: { inventoryItemId: itemId }, data: { inventoryItemId: null, lotId: null } });
      // a combined lot that still holds other books is never deleted with one of them
      const stillShared = await tx.lotMember.findFirst({ where: { inventoryItemId: itemId, isActive: true, removedAt: null, lot: { members: { some: { removedAt: null, inventoryItemId: { not: itemId } } } } } });
      if (stillShared) throw new AppError("CONFLICT", `הספר ${item.inventoryNumber} נמצא בלוט משולב - הסירו אותו מהלוט לפני המחיקה`);
      // the book's memberships (history rows included) go with it; lots cascade to LotDisplayAsset / LotDescriptionVersion / LotCategoryNote / LotMember
      await tx.lotMember.deleteMany({ where: { inventoryItemId: itemId } });
      // the shared-description runs of a lot go with it (their lot link cannot be emptied)
      await tx.lotAiRun.deleteMany({ where: { lot: { inventoryItemId: itemId } } });
      await tx.lot.deleteMany({ where: { inventoryItemId: itemId } });
      // assets cascade to PhotoFile / LotDisplayAsset
      await tx.photoAsset.deleteMany({ where: { inventoryItemId: itemId } });
      await tx.inventoryItem.update({ where: { id: itemId }, data: { primaryAssetId: null } });
      // movements, status events, analyses and category notes cascade with the book
      await tx.inventoryItem.delete({ where: { id: itemId } });
      await tx.auditLog.create({
        data: {
          organizationId: job.organizationId,
          userId: item.deletionRequestedById,
          action: "inventory.deleted_permanently",
          entityType: "inventory",
          entityId: itemId,
          // captureIds let a paired capture station remove its local copies (see /api/agent/deleted-captures)
          data: { inventoryNumber: item.inventoryNumber, barcode: item.barcode, title: item.title, files: keys.length, captureIds } as Prisma.InputJsonValue,
        },
      });
    },
    { timeout: 60_000 },
  );
  return { files: keys.length, done: true };
}

export async function runDeleteItemsJob(job: Job) {
  const { itemIds } = job.payload as { itemIds: string[] };
  let done = 0;
  const errors: string[] = [];
  for (const id of itemIds) {
    try {
      await deleteOneItem(job, id);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      log.error("book deletion failed", { jobId: job.id, itemId: id, err });
    }
    done++;
    await db.job.update({ where: { id: job.id }, data: { progress: done } });
  }
  // the worker retries the whole job (with backoff); books that are already gone are skipped
  if (errors.length) throw new Error(`${errors.length} ספרים לא נמחקו במלואם: ${errors[0]}`);
}

/* ───────────────────────── catalogs ───────────────────────── */

export interface CatalogDeletePreview {
  catalogs: { id: string; number: string; name: string; house: string; lots: number; activeLots: number; sold: number; offered: number }[];
  totalLots: number;
  soldLots: number;
  openPickTasks: number;
}

async function scopedCatalogs(user: UserPrincipal, ids: string[]) {
  const cats = await db.catalog.findMany({ where: { organizationId: user.organizationId, id: { in: ids } }, include: { auctionHouse: { select: { name: true } } } });
  if (cats.length !== new Set(ids).size) throw notFound("חלק מהקטלוגים");
  for (const c of cats) assertHouse(user, c.auctionHouseId);
  return cats;
}

export async function previewDeleteCatalogs(user: UserPrincipal, ids: string[]): Promise<CatalogDeletePreview> {
  const cats = await scopedCatalogs(user, ids);
  const stats = await db.lot.groupBy({ by: ["catalogId", "assignmentStatus", "commercialStatus"], where: { catalogId: { in: ids } }, _count: { _all: true } });
  const picks = await db.pickTask.count({ where: { lot: { catalogId: { in: ids } }, status: { in: ["OPEN", "PICKED", "PACKED"] } } });
  const rows = cats.map((c) => {
    const s = stats.filter((x) => x.catalogId === c.id);
    const n = (f: (x: (typeof s)[number]) => boolean) => s.filter(f).reduce((a, x) => a + x._count._all, 0);
    return {
      id: c.id,
      number: c.number,
      name: c.name,
      house: c.auctionHouse.name,
      lots: n(() => true),
      activeLots: n((x) => x.assignmentStatus === "ACTIVE"),
      sold: n((x) => x.commercialStatus === "SOLD"),
      offered: n((x) => x.commercialStatus === "OFFERED"),
    };
  });
  return { catalogs: rows, totalLots: rows.reduce((a, r) => a + r.lots, 0), soldLots: rows.reduce((a, r) => a + r.sold, 0), openPickTasks: picks };
}

export async function requestDeleteCatalogs(user: UserPrincipal, ids: string[]) {
  for (const c of await scopedCatalogs(user, ids)) if (catalogIsFrozen(c)) throw new AppError("FORBIDDEN", `קטלוג ${c.number}: ${CATALOG_FROZEN_MESSAGE}`, { code: "CATALOG_FROZEN" });
  const preview = await previewDeleteCatalogs(user, ids);
  const job = await db.job.create({
    data: { organizationId: user.organizationId, type: "DELETE_CATALOGS", payload: { catalogIds: ids } as Prisma.InputJsonValue, progressTotal: ids.length, createdById: user.userId },
  });
  await audit(user, { action: "catalog.delete_requested", entityType: "catalog", entityId: job.id, data: { count: ids.length, lots: preview.totalLots, jobId: job.id } });
  return { jobId: job.id, requested: ids.length };
}

/**
 * One catalog, one transaction (+ status sync):
 *  - the lots (assignments) are deleted; each book stays with its photos, location and history;
 *  - a book whose deleted lot was SOLD keeps the commercial status SOLD (the sale happened — only the
 *    catalog's presentation record goes), every other book falls back to its latest remaining assignment
 *    or UNASSIGNED;
 *  - open pick tasks stay (their lot reference becomes empty; the reason text names the sale);
 *  - photos shot "for" this catalog keep existing (provenance reference is cleared by the FK).
 */
async function deleteCatalogRows(job: Job, catalogId: string) {
  const catalog = await db.catalog.findFirst({ where: { id: catalogId, organizationId: job.organizationId } });
  if (!catalog || catalogIsFrozen(catalog)) return;
  const lots = await db.lot.findMany({ where: { catalogId }, select: { id: true, inventoryItemId: true, commercialStatus: true, members: { where: { removedAt: null }, select: { inventoryItemId: true } } } });
  const itemsOf = (l: (typeof lots)[number]) => [...new Set([l.inventoryItemId, ...l.members.map((m) => m.inventoryItemId)])];
  const soldItems = new Set(lots.filter((l) => l.commercialStatus === "SOLD").flatMap(itemsOf));
  const itemIds = [...new Set(lots.flatMap(itemsOf))];
  const principal = { kind: "user", userId: job.createdById, organizationId: job.organizationId, role: "ADMIN" } as unknown as UserPrincipal;
  await db.$transaction(
    async (tx) => {
      // the shared-description runs of a lot go with it (their lot link cannot be emptied)
      await tx.lotAiRun.deleteMany({ where: { lot: { catalogId } } });
      await tx.lot.deleteMany({ where: { catalogId } });
      await tx.catalog.delete({ where: { id: catalogId } });
      for (const itemId of itemIds) {
        if (soldItems.has(itemId)) continue;
        await syncItemCommercial(tx, principal, itemId, { reason: `קטלוג ${catalog.number} נמחק` });
      }
      await tx.auditLog.create({
        data: {
          organizationId: job.organizationId,
          userId: job.createdById,
          action: "catalog.deleted_permanently",
          entityType: "catalog",
          entityId: catalogId,
          data: { number: catalog.number, name: catalog.name, lots: lots.length, sold: soldItems.size } as Prisma.InputJsonValue,
        },
      });
    },
    { timeout: 120_000 },
  );
}

export async function runDeleteCatalogsJob(job: Job) {
  const { catalogIds } = job.payload as { catalogIds: string[] };
  let done = 0;
  const errors: string[] = [];
  for (const id of catalogIds) {
    try {
      await deleteCatalogRows(job, id);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      log.error("catalog deletion failed", { jobId: job.id, catalogId: id, err });
    }
    done++;
    await db.job.update({ where: { id: job.id }, data: { progress: done } });
  }
  if (errors.length) throw new Error(`${errors.length} קטלוגים לא נמחקו: ${errors[0]}`);
}

/* ───────────────────────── catalog items (assignments) ───────────────────────── */

/**
 * Removes books from a catalog (the books themselves are never touched). Items that already carry a
 * commercial outcome are refused one by one and reported.
 */
export async function removeLotsFromCatalog(user: UserPrincipal, catalogId: string, lotIds: string[]) {
  const catalog = await db.catalog.findFirst({ where: { id: catalogId, organizationId: user.organizationId } });
  if (!catalog) throw notFound("הקטלוג");
  assertHouse(user, catalog.auctionHouseId);
  const lots = await db.lot.findMany({ where: { id: { in: lotIds }, catalogId, organizationId: user.organizationId } });
  const done: string[] = [];
  const failed: { lotId: string; message: string }[] = [];
  for (const lot of lots) {
    if (lot.commercialStatus !== "ASSIGNED") {
      failed.push({ lotId: lot.id, message: `פריט ${lot.lotNumber}: יש לו מצב מסחרי — יש לסיים את השיוך, לא למחוק` });
      continue;
    }
    if (await db.pickTask.count({ where: { lotId: lot.id } })) {
      failed.push({ lotId: lot.id, message: `פריט ${lot.lotNumber}: קיימות משימות ליקוט` });
      continue;
    }
    if (lot.mergedIntoLotId) {
      failed.push({ lotId: lot.id, message: `פריט ${lot.lotNumber}: אוחד ללוט אחר ונשמר כהיסטוריה` });
      continue;
    }
    const bookIds = (await db.lotMember.findMany({ where: { lotId: lot.id, removedAt: null }, select: { inventoryItemId: true } })).map((m) => m.inventoryItemId);
    if (bookIds.length > 1) {
      failed.push({ lotId: lot.id, message: `פריט ${lot.lotNumber}: זה לוט משולב - יש לפרק אותו לפני הסרתו מהקטלוג` });
      continue;
    }
    await db.$transaction(async (tx) => {
      // the shared-description runs of a lot go with it (their lot link cannot be emptied)
      await tx.lotAiRun.deleteMany({ where: { lotId: lot.id } });
      await tx.lot.delete({ where: { id: lot.id } });
      for (const itemId of bookIds.length ? bookIds : [lot.inventoryItemId]) await syncItemCommercial(tx, user, itemId, { reason: `השיוך לקטלוג ${catalog.number} הוסר` });
      await compactLotNumbers(tx, catalogId);
    });
    done.push(lot.id);
  }
  if (done.length) await audit(user, { action: "catalog.lots_removed", entityType: "catalog", entityId: catalogId, data: { count: done.length } });
  return { done, failed };
}

/* ───────────────────────── status ───────────────────────── */

/** Progress of a deletion job, plus how many of its books still wait for their files to be removed. */
export async function deletionStatus(user: UserPrincipal, jobId: string) {
  const job = await db.job.findFirst({ where: { id: jobId, organizationId: user.organizationId, type: { in: ["DELETE_ITEMS", "DELETE_CATALOGS"] } } });
  if (!job) throw notFound("משימת המחיקה");
  const payload = job.payload as { itemIds?: string[]; catalogIds?: string[] };
  const remaining = job.type === "DELETE_ITEMS" ? await db.inventoryItem.count({ where: { id: { in: payload.itemIds ?? [] } } }) : await db.catalog.count({ where: { id: { in: payload.catalogIds ?? [] } } });
  const total = job.progressTotal;
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    total,
    deleted: Math.max(0, total - remaining),
    remaining,
    /** "in progress" while queued/running or while the worker is still retrying failed files */
    inProgress: job.status === "QUEUED" || job.status === "RUNNING",
    error: job.error,
    finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}

/** Station-side cleanup: capture ids of books deleted permanently since `since` (a paired station removes its local copies). */
export async function deletedCaptureIds(orgId: string, since: Date) {
  const rows = await db.auditLog.findMany({
    where: { organizationId: orgId, action: "inventory.deleted_permanently", createdAt: { gt: since } },
    select: { createdAt: true, data: true },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  return {
    captureIds: rows.flatMap((r) => ((r.data as { captureIds?: string[] } | null)?.captureIds ?? [])),
    until: rows.at(-1)?.createdAt.toISOString() ?? since.toISOString(),
  };
}

/**
 * The worker's sweep: books whose wait in the recycle bin is over get their purge job, and so does a book whose purge job
 * failed for good or was lost, so "deletion in progress" always ends. A book still waiting is never touched.
 */
export async function purgeBinnedBooks(orgId: string, retentionDays = BIN_RETENTION_DAYS) {
  const cutoff = new Date(Date.now() - retentionDays * DAY_MS);
  const marked = await db.inventoryItem.findMany({ where: { organizationId: orgId, deletionRequestedAt: { not: null } }, select: { id: true, deletionRequestedAt: true, deletionRequestedById: true }, take: 500 });
  if (!marked.length) return 0;
  const [running, failed] = await Promise.all([booksBeingPurged(orgId, ["QUEUED", "RUNNING"]), booksBeingPurged(orgId, ["FAILED"])]);
  const todo = marked.filter((m) => !running.has(m.id) && (m.deletionRequestedAt! < cutoff || failed.has(m.id)));
  if (!todo.length) return 0;
  await db.job.create({
    data: { organizationId: orgId, type: "DELETE_ITEMS", payload: { itemIds: todo.map((t) => t.id) } as Prisma.InputJsonValue, progressTotal: todo.length, createdById: todo[0]!.deletionRequestedById },
  });
  return todo.length;
}
