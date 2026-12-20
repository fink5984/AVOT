import "server-only";
import { runPriceSuggestionJob } from "../services/price-suggestions";
import type { Job } from "@prisma/client";
import { db } from "../db";
import { log } from "../log";
import { storage } from "../storage";
import { runExportJob } from "../services/exports";
import { processAssetDerivatives, enqueueFinalStage } from "../services/derivatives";
import { finalizeProcessedAsset, markFinalFailed } from "../services/book-processing";
import { wakeWaitingAnalysis } from "../services/object-processing";
import { purgeExpiredTrash } from "../services/assets";
import { resumeStalledDeletions, runDeleteCatalogsJob, runDeleteItemsJob } from "../services/deletion";
import { recoverOrphanRuns, runAiAnalysisJob } from "../services/ai-analysis";
import { runAiRewriteJob } from "../services/ai-rewrite";
import { runFinalizeJob } from "../services/finalizer";
import { runCompletionJob } from "../services/approval-completion";
import { runDesignRenderJob } from "../services/designs";
import { runDirectionJob } from "../services/art-direction";
import { runLotCoverJob } from "../services/lot-cover";
import { resolvePipelineSettings } from "../ai/pipeline-settings";
import { failRun, processRun, recoverSyncRuns } from "../bidspirit/sync";
import { AUTO_INTERVAL_MS, pokeAutoSync, retryLater, sweepAutoSync } from "../bidspirit/auto";
import { refreshPublication } from "../bidspirit/publication";
import { sweepCustomerPulls } from "../bidspirit/customer-sync";
import { concurrencyFromEnv, LANES, laneOf, maxAttempts, MAX_SYNC_DEFERRALS, type Concurrency, type Lane } from "./lanes";
import { claimLane, deferJob, enqueueJob, finishJob, heartbeatJob, HEARTBEAT_MS, JobDeferred, LeaseLost, onEnqueue, recoverStaleJobs, retryJob, WORKER_ID } from "./queue";

/*
 * The scheduler of this server process. Every lane runs its jobs concurrently up to its limit (counted across every
 * instance in the database), so a long book analysis never delays an editor's fix, image processing or an export.
 */

const POLL_MS = 1500;
const RECOVER_MS = 30_000;
const MAINTENANCE_MS = 10 * 60 * 1000;
const SETTINGS_MS = 30_000;

let started = false;
let ticking = false;
let again = false;

/** jobs this process is running now, per lane (monitoring) */
export const localRunning = new Map<Lane, number>();

let cachedLimits: { at: number; value: Concurrency } | null = null;
/** The environment defaults, raised or lowered by the "הגדרות AI" tab (concurrency). */
export async function laneLimits(): Promise<Concurrency> {
  if (cachedLimits && Date.now() - cachedLimits.at < SETTINGS_MS) return cachedLimits.value;
  const value = concurrencyFromEnv();
  const rows = await db.aiSettings.findMany({ select: { pipeline: true }, take: 20 });
  const configured = rows.map((r) => (r.pipeline as { concurrency?: Partial<Concurrency> } | null)?.concurrency).filter((x): x is Partial<Concurrency> => !!x);
  if (configured.length) {
    const merged = resolvePipelineSettings({ concurrency: Object.assign({}, ...configured) }).concurrency;
    for (const lane of LANES) if (configured.some((c) => c[lane] !== undefined)) value[lane] = merged[lane];
  }
  cachedLimits = { at: Date.now(), value };
  return value;
}

async function handle(job: Job) {
  if (job.type === "EXPORT_ZIP") await runExportJob(job);
  else if (job.type === "PROCESS_ASSET") await processAssetDerivatives((job.payload as { assetId: string }).assetId);
  else if (job.type === "PROCESS_FINAL" || job.type === "CUTOUT") await finalizeProcessedAsset((job.payload as { assetId: string }).assetId);
  else if (job.type === "DELETE_ITEMS") await runDeleteItemsJob(job);
  else if (job.type === "DELETE_CATALOGS") await runDeleteCatalogsJob(job);
  else if (job.type === "AI_ANALYZE") await runAiAnalysisJob(job);
  else if (job.type === "AI_REWRITE") await runAiRewriteJob(job);
  else if (job.type === "CATALOG_FINALIZE") await ((job.payload as { mode?: string }).mode === "complete" ? runCompletionJob(job) : runFinalizeJob(job));
  else if (job.type === "DESIGN_RENDER") {
    const { mode } = job.payload as { mode?: string };
    await (mode === "direct" ? runDirectionJob(job) : mode === "lot" ? runLotCoverJob(job) : runDesignRenderJob(job));
  }
  else if (job.type === "PRICE_SUGGEST") await runPriceSuggestionJob(job);
  else if (job.type === "EXTERNAL_SYNC") {
    const { runId } = job.payload as { runId: string };
    await processRun(runId, () => heartbeatJob(job));
    if (await db.syncRunItem.count({ where: { runId, status: { in: ["FAILED", "CONFLICT"] } } })) retryLater();
  }
  else if (job.type === "PURGE_TRASH") {
    const org = await db.organization.findUnique({ where: { id: job.organizationId } });
    if (org) await purgeExpiredTrash(org.id, org.trashRetentionDays);
  }
  // a cover, a picture or a text that a job made may belong on the auction site; so may what changed during a sync
  pokeAutoSync();
}

/** Runs one claimed job to its end: heartbeat while it works, then success / wait / retry / failure. */
export async function runJob(job: Job) {
  const beat = setInterval(() => {
    void heartbeatJob(job)
      .then((ours) => {
        if (!ours) log.warn("job lease lost", { jobId: job.id, type: job.type });
      })
      .catch((err) => log.warn("job heartbeat failed", { jobId: job.id, err }));
  }, HEARTBEAT_MS);
  try {
    await handle(job);
    await finishJob(job, "SUCCEEDED");
  } catch (err) {
    if (err instanceof LeaseLost) return;
    if (err instanceof JobDeferred) {
      // waiting for a quota or for photos: back to the queue, the slot is free meanwhile
      if (await deferJob(job, err.retryAfterMs, err.waitReason, job.type === "EXTERNAL_SYNC" ? MAX_SYNC_DEFERRALS : undefined)) return;
      if (job.type === "EXTERNAL_SYNC") await failRun((job.payload as { runId: string }).runId, err.waitReason).catch(() => undefined);
      await finishJob(job, "FAILED", `המשימה נדחתה יותר מדי פעמים: ${err.waitReason}`);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    // an AI run retries provider errors itself and marks its own failure: re-running it would only spend money again
    const final = (err as { noRetry?: boolean } | null)?.noRetry === true;
    const retry = !final && job.attempts < maxAttempts(job.type);
    log.error("job failed", { jobId: job.id, type: job.type, attempt: job.attempts, retry, err });
    if (retry) await retryJob(job, 30_000 * job.attempts, message);
    else await finishJob(job, "FAILED", message);
    if (!retry && job.type === "EXTERNAL_SYNC") await failRun((job.payload as { runId: string }).runId, "הסנכרון נקטע שוב ושוב").catch(() => undefined);
    if (!retry && (job.type === "PROCESS_FINAL" || job.type === "CUTOUT")) {
      const { assetId } = job.payload as { assetId: string };
      await markFinalFailed(assetId, message).catch(() => undefined);
      const asset = await db.photoAsset.findUnique({ where: { id: assetId }, select: { inventoryItemId: true } }).catch(() => null);
      if (asset) await wakeWaitingAnalysis(asset.inventoryItemId).catch(() => undefined);
    }
  } finally {
    clearInterval(beat);
  }
}

/** Claims what every lane has room for and starts it without waiting for it. Returns the number of jobs started. */
export async function tick(workerId = WORKER_ID): Promise<number> {
  if (ticking) {
    again = true;
    return 0;
  }
  ticking = true;
  let n = 0;
  try {
    const limits = await laneLimits();
    for (const lane of LANES) {
      const jobs = await claimLane(lane, limits[lane], workerId);
      for (const job of jobs) {
        n++;
        const key = laneOf(job.type);
        localRunning.set(key, (localRunning.get(key) ?? 0) + 1);
        void runJob(job)
          .catch((err) => log.error("job runner failed", { jobId: job.id, err }))
          .finally(() => {
            localRunning.set(key, (localRunning.get(key) ?? 1) - 1);
            // a slot is free: look again at once
            setTimeout(() => void tick(workerId), 20).unref?.();
          });
      }
    }
  } catch (err) {
    log.error("job worker tick failed", { err });
  } finally {
    ticking = false;
    if (again) {
      again = false;
      setTimeout(() => void tick(workerId), 20).unref?.();
    }
  }
  return n;
}

/** Periodic housekeeping: missed derivatives, trash purge, expired exports, lost AI runs. */
async function maintenance() {
  try {
    await recoverStaleJobs();

    const unprocessed = await db.photoAsset.findMany({
      where: {
        processingStatus: "PENDING",
        createdAt: { lt: new Date(Date.now() - 2 * 60 * 1000) },
        files: { some: { role: "PRIMARY", uploadStatus: "VERIFIED" } },
      },
      select: { id: true, organizationId: true },
      take: 50,
    });
    for (const a of unprocessed) {
      const exists = await db.job.findFirst({
        where: { type: "PROCESS_ASSET", status: { in: ["QUEUED", "RUNNING"] }, payload: { path: ["assetId"], equals: a.id } },
      });
      if (!exists) await enqueueJob({ organizationId: a.organizationId, type: "PROCESS_ASSET", payload: { assetId: a.id } });
    }

    const orgs = await db.organization.findMany({ select: { id: true, trashRetentionDays: true } });
    for (const org of orgs) {
      await purgeExpiredTrash(org.id, org.trashRetentionDays);
      await resumeStalledDeletions(org.id);
    }

    // a preview exists but the full-resolution pass was lost (restart, deleted job) → queue it again
    const stuck = await db.photoAsset.findMany({
      where: { imageState: "PREVIEW_READY", updatedAt: { lt: new Date(Date.now() - 5 * 60 * 1000) }, deletedAt: null },
      select: { id: true, organizationId: true },
      take: 50,
    });
    for (const a of stuck) {
      const active = await db.job.findFirst({
        where: { type: { in: ["PROCESS_FINAL", "CUTOUT"] }, status: { in: ["QUEUED", "RUNNING"] }, payload: { path: ["assetId"], equals: a.id } },
        select: { id: true },
      });
      if (!active) await enqueueFinalStage(a.organizationId, a.id);
    }

    // AI runs whose background job was lost never leave the item "analysing" forever
    await recoverOrphanRuns();
    await recoverSyncRuns();

    // the call ledger is kept for monitoring and cost reports; unfinished leftovers are closed
    await db.aiCall.updateMany({ where: { finishedAt: null, leaseUntil: { lt: new Date() } }, data: { finishedAt: new Date(), ok: false, errorKind: "interrupted" } });

    const expired = await db.job.findMany({
      where: { type: "EXPORT_ZIP", expiresAt: { lt: new Date() }, resultKey: { not: null } },
      take: 100,
    });
    for (const job of expired) {
      await storage().delete(job.resultKey!).catch(() => undefined);
      await db.job.update({ where: { id: job.id }, data: { resultKey: null } });
    }
  } catch (err) {
    log.error("maintenance failed", { err });
  }
}

export function startJobWorker() {
  if (started) return;
  started = true;
  log.info("job worker started", { workerId: WORKER_ID });
  onEnqueue(() => void tick());
  setInterval(() => void tick(), POLL_MS).unref();
  setInterval(() => void recoverStaleJobs().catch((err) => log.error("job recovery failed", { err })), RECOVER_MS).unref();
  setInterval(maintenance, MAINTENANCE_MS).unref();
  // the hourly safety look: which catalogs were published (one request per connection), and what waits to be sent
  const publication = () => void refreshPublication().catch((err) => log.error("bidspirit publication look failed", { err }));
  setInterval(publication, AUTO_INTERVAL_MS).unref();
  setTimeout(publication, 30_000).unref();
  setInterval(() => void sweepAutoSync().catch((err) => log.error("bidspirit automatic sync failed", { err })), AUTO_INTERVAL_MS).unref();
  // once a day (checked hourly, decided from the log): whoever registered in Bidspirit since the last look joins the customers
  const customers = () => void sweepCustomerPulls().catch((err) => log.error("bidspirit customer look failed", { err }));
  setInterval(customers, AUTO_INTERVAL_MS).unref();
  setTimeout(customers, 5 * 60_000).unref();
  setTimeout(maintenance, 15_000).unref();
  // whatever waited while the server was down or being replaced goes now, not in an hour
  pokeAutoSync();
}
