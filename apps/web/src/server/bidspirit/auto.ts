import "server-only";
import type { Catalog, ExternalLot, ExternalSale, PlatformConnection } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { AppError, forbidden } from "../errors";
import { audit } from "../audit";
import { log } from "../log";
import { canUser } from "../auth/permissions";
import type { UserPrincipal } from "../auth/principal";
import { enqueueJob } from "../jobs/queue";
import { isVerified, noteConnectionError, writeBlockers } from "./connection";
import type { Approvals } from "./execute";
import { payloadHash, type LotPayload } from "./mapper";
import { PlatformError } from "./platform";
import { evaluate, storageIssues } from "./readiness";
import { catalogContext } from "./sales";
import { ACTIVE_RUN, currentLots, goneLots, isPending, publishedCoverLots, queueRun, waitingForCombined } from "./sync";

/*
 * Automatic synchronization. The server looks at every catalog that has it switched on and starts an ordinary run for
 * what is ready and differs from the platform - whatever made the change (approval, editing, a new cover, a move), so no
 * screen has to remember to report it. A catalog with nothing to send causes no request to the platform at all.
 */

export const AUTO_INTERVAL_MS = 20_000;
/** a version that failed is tried again after a while, and only a few times: then it waits for a change or a person */
const RETRY_AFTER_MS = 15 * 60_000;
const MAX_FAILURES = 3;

/** sales whose run could not even start: left alone for a while */
const heldBack = new Map<string, number>();

type Sale = ExternalSale & { connection: PlatformConnection; catalog: Catalog };

const STOPPED_CONNECTION: Record<string, string> = {
  AUTH_FAILED: "ההתחברות לביטספיריט נכשלה. יש לבדוק את החיבור בהגדרות.",
  MFA_REQUIRED: "ביטספיריט מבקש קוד אימות. הזינו אותו בהגדרות החיבור, והסנכרון ימשיך.",
  STALE_CLIENT: "גרסת הממשק של ביטספיריט התעדכנה. יש לעדכן בהגדרות החיבור.",
};

/** why nothing is sent by itself right now; null = it is working */
export function autoPaused(connection: PlatformConnection, catalog: Pick<Catalog, "status" | "saleFinishedAt" | "saleDate">, now = new Date()): string | null {
  if (catalog.status === "ARCHIVED") return "הקטלוג בארכיון";
  if (catalog.saleFinishedAt) return "המכירה כבר הסתיימה";
  if (catalog.saleDate && catalog.saleDate.toISOString().slice(0, 10) < now.toISOString().slice(0, 10)) return "תאריך המכירה של הקטלוג עבר";
  return STOPPED_CONNECTION[connection.status] ?? writeBlockers(connection)[0] ?? null;
}

async function failedTooOften(row: ExternalLot, hash: string): Promise<boolean> {
  if (row.status !== "ERROR" && row.status !== "CONFLICT") return false;
  const items = await db.syncRunItem.findMany({ where: { externalLotId: row.id, status: { in: ["FAILED", "CONFLICT"] } }, orderBy: { finishedAt: "desc" }, take: MAX_FAILURES, select: { payload: true, action: true, finishedAt: true } });
  const same = items.filter((i) => i.action !== "HIDE" && payloadHash(i.payload as unknown as LotPayload) === hash);
  if (!same.length) return false;
  return same.length >= MAX_FAILURES || Date.now() - (same[0]!.finishedAt?.getTime() ?? 0) < RETRY_AFTER_MS;
}

/**
 * The lots the next round will send. The screens show them as being synchronized, so nobody presses the button for
 * something that is already on its way.
 */
export async function queuedLots(sale: Sale, lots: { lotId: string; hash: string; row: ExternalLot | undefined; blocked: boolean }[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!sale.autoSync || autoPaused(sale.connection, sale.catalog) || (heldBack.get(sale.id) ?? 0) > Date.now()) return out;
  for (const l of lots) if (!l.blocked && isPending(l.row, l.hash) && !(l.row && (await failedTooOften(l.row, l.hash)))) out.add(l.lotId);
  return out;
}

const nudged = new Map<string, number>();

/** Somebody is looking at a lot that waits: its catalog's round starts now rather than at the next tick. */
export function nudgeAutoSync(catalogId: string): void {
  if ((nudged.get(catalogId) ?? 0) > Date.now()) return;
  nudged.set(catalogId, Date.now() + 5000);
  void db.externalSale
    .findMany({ where: { catalogId, autoSync: true, unlinkedAt: null }, include: { connection: true, catalog: true } })
    .then(async (sales) => {
      for (const sale of sales) await autoSyncSale(sale);
    })
    .catch((err) => log.error("bidspirit automatic sync failed", { catalogId, err }));
}

/** Starts a run for one catalog if there is something to send. Returns the run id. */
export async function autoSyncSale(sale: Sale): Promise<string | null> {
  const { connection, catalog } = sale;
  if (autoPaused(connection, catalog)) return null;

  const active = await db.syncRun.findFirst({ where: { saleId: sale.id, status: { in: ACTIVE_RUN } } });
  if (active) {
    // the connection was fixed (a code was entered): what stopped continues by itself
    if (active.status === "NEEDS_ATTENTION" && connection.status === "OK") {
      const job = await enqueueJob({ organizationId: active.organizationId, type: "EXTERNAL_SYNC", payload: { runId: active.id } });
      await db.syncRun.update({ where: { id: active.id }, data: { status: "QUEUED", jobId: job.id, error: null } });
      return active.id;
    }
    return null;
  }

  const rows = await db.externalLot.findMany({ where: { saleId: sale.id } });
  const rowOf = new Map(rows.map((r) => [r.lotId, r]));
  const all = await currentLots(connection, sale, sale.organizationId, catalog.id);
  const pending = all.filter((l) => isPending(rowOf.get(l.source.lotId), l.hash));
  const blocked = new Set((await evaluate(pending, all, { publishedCover: publishedCoverLots(rows) })).filter((i) => i.blocking).map((i) => i.lotId));
  // the files are looked up only for lots that would otherwise go: a catalog being prepared has hundreds of pictures
  for (const i of await storageIssues(pending.filter((l) => !blocked.has(l.source.lotId)))) blocked.add(i.lotId);
  const ready: string[] = [];
  for (const l of pending) {
    const row = rowOf.get(l.source.lotId);
    if (!blocked.has(l.source.lotId) && !(row && (await failedTooOften(row, l.hash)))) ready.push(l.source.lotId);
  }
  // hiding needs the same proof as any other write
  const gone = writeBlockers(connection, ["hideLot"]).length ? [] : await goneLots(sale.id, catalog.id, rows, isVerified(connection, "deleteLot"));
  // what was combined into a lot that cannot go up yet stays as it is until it can
  const stays = new Set((gone.length ? await waitingForCombined(catalog.id, rows, all, async () => []) : []).map((r) => r.id));
  const hide = gone.filter((r) => !stays.has(r.id));
  const waiting = hide.length
    ? await db.syncRunItem.findMany({ where: { externalLotId: { in: hide.map((r) => r.id) }, action: "HIDE", status: "FAILED", finishedAt: { gt: new Date(Date.now() - RETRY_AFTER_MS) } }, select: { externalLotId: true } })
    : [];
  const hideNow = hide.filter((r) => !waiting.some((w) => w.externalLotId === r.id));
  if (!ready.length && !hideNow.length) return null;
  if ((heldBack.get(sale.id) ?? 0) > Date.now()) return null;

  // given in advance by switching automatic synchronization on; a lot that AVOT did not create is still never taken over
  const approvals: Approvals = { removeImages: !writeBlockers(connection, ["removeImage"]).length, overwriteRemote: true, publishedSale: true };
  try {
    const run = await queueRun({ organizationId: sale.organizationId, userId: sale.autoSyncById, catalog, connection, link: sale }, { kind: "CHANGES", approvals }, approvals, { lotIds: ready, hide: hideNow });
    return run.runId;
  } catch (err) {
    if (err instanceof PlatformError) await noteConnectionError(connection.id, err);
    // somebody started a run a moment ago, or the platform refused: the next round looks again
    if (!(err instanceof AppError) && !(err instanceof PlatformError)) throw err;
    // the platform refusing is left alone for a while; something passing here (the data was changing) is not
    heldBack.set(sale.id, Date.now() + (err instanceof PlatformError ? RETRY_AFTER_MS : 60_000));
    log.warn("bidspirit automatic sync not started", { saleId: sale.id, reason: err.message });
    return null;
  }
}

let sweeping = false;

export async function sweepAutoSync(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const sales = await db.externalSale.findMany({ where: { autoSync: true, unlinkedAt: null }, include: { connection: true, catalog: true } });
    for (const sale of sales) {
      await autoSyncSale(sale).catch((err) => log.error("bidspirit automatic sync failed", { saleId: sale.id, err: err instanceof Prisma.PrismaClientKnownRequestError ? err.code : err }));
    }
  } finally {
    sweeping = false;
  }
}

export async function setAutoSync(user: UserPrincipal, catalogId: string, on: boolean) {
  // switching it on approves in advance what a person would otherwise approve each time
  if (!canUser(user, "bidspirit.sync") || (on && !canUser(user, "bidspirit.approve"))) throw forbidden();
  const { link } = await catalogContext(user, catalogId);
  if (!link) throw new AppError("CONFLICT", "הקטלוג אינו מקושר למכירה בביטספיריט");
  await db.externalSale.update({ where: { id: link.id }, data: { autoSync: on, autoSyncById: on ? user.userId : null } });
  await audit(user, { action: on ? "bidspirit.auto_on" : "bidspirit.auto_off", entityType: "catalog", entityId: catalogId, data: { saleId: link.externalId } });
}
