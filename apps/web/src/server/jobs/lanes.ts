/*
 * The scheduling rules of the background queue: which resource ("lane") a job type uses, how urgent it is, and how
 * many jobs of a lane may run at once - across every server instance (see queue.ts).
 *
 * Lanes keep resources apart: AI analyses never occupy the slots reserved for an editor's focused fix, and heavy image
 * processing / rendering never occupies an AI slot. To a person it is still one analysis; the split is technical.
 *
 * Pure (no database), so the order of the queue can be unit tested.
 */
import type { JobType } from "@prisma/client";

export const LANES = ["interactive", "analysis", "image", "cutout", "render", "external", "maintenance"] as const;
export type Lane = (typeof LANES)[number];

export const LANE_TYPES: Record<Lane, JobType[]> = {
  /** a person is waiting for the answer: targeted fixes, the check of an approved text */
  interactive: ["AI_REWRITE", "CATALOG_FINALIZE"],
  analysis: ["AI_ANALYZE", "PRICE_SUGGEST"],
  image: ["PROCESS_ASSET", "PROCESS_FINAL"],
  /** the background-removal model: heavy, so one at a time */
  cutout: ["CUTOUT"],
  render: ["DESIGN_RENDER"],
  /** synchronization to an outside platform: one at a time, so it is never flooded */
  external: ["EXTERNAL_SYNC"],
  maintenance: ["EXPORT_ZIP", "DELETE_ITEMS", "DELETE_CATALOGS", "PURGE_TRASH"],
};

export const laneOf = (type: JobType): Lane => LANES.find((l) => LANE_TYPES[l].includes(type)) ?? "maintenance";

/** Priority of work by how urgent it is (higher first). */
export const PRIORITY = {
  /** a focused fix an editor asked for */
  focusedFix: 100,
  /** another interactive action that needs a quick answer */
  interactive: 80,
  /** a new book's analysis a worker started */
  manualAnalysis: 70,
  /** the automatic analysis after photography */
  autoAnalysis: 50,
  /** completing existing books */
  backfill: 10,
} as const;

export const TYPE_PRIORITY: Record<JobType, number> = {
  AI_REWRITE: PRIORITY.focusedFix,
  CATALOG_FINALIZE: PRIORITY.interactive,
  AI_ANALYZE: PRIORITY.autoAnalysis,
  PROCESS_ASSET: 70,
  PROCESS_FINAL: 55,
  CUTOUT: 55,
  DESIGN_RENDER: 60,
  EXTERNAL_SYNC: 65,
  // never before a book's analysis
  PRICE_SUGGEST: 30,
  EXPORT_ZIP: 70,
  DELETE_ITEMS: 40,
  DELETE_CATALOGS: 40,
  PURGE_TRASH: 20,
};

/**
 * A waiting job gains one point per minute up to this: low priority work (backfill, 10 -> 55) eventually passes new
 * automatic analyses (50) and is never starved, but never passes a focused fix.
 */
export const MAX_AGE_BOOST = 45;

export function effectivePriority(job: { type: JobType; priority: number | null; runAfter: Date }, now = new Date()): number {
  const waited = Math.max(0, Math.floor((now.getTime() - job.runAfter.getTime()) / 60_000));
  return (job.priority ?? TYPE_PRIORITY[job.type]) + Math.min(waited, MAX_AGE_BOOST);
}

export type Concurrency = Record<Lane, number>;

export const DEFAULT_CONCURRENCY: Concurrency = { analysis: 4, interactive: 2, image: 2, cutout: 1, render: 1, external: 1, maintenance: 1 };
export const CONCURRENCY_BOUNDS: [number, number] = [0, 16];

/** How many backfill (lowest priority) analyses may run at once, so a mass completion never fills the analysis lane. */
export const MAX_RUNNING_BACKFILL = 1;

/** Attempts of a job before it is marked FAILED (a deferral for a rate limit / waiting photos is not an attempt). */
export function maxAttempts(type: JobType): number {
  // a long synchronization may be interrupted by several deployments; each attempt continues where it stopped
  if (type === "EXTERNAL_SYNC") return 20;
  return type === "DELETE_ITEMS" || type === "DELETE_CATALOGS" ? 6 : 3;
}
/** A job put back to wait this many times is failed: something does not clear by itself. */
export const MAX_DEFERRALS = 60;
/** a large catalog under a platform rate limit waits many times, and that is normal */
export const MAX_SYNC_DEFERRALS = 2000;

/** Environment defaults (JOB_CONCURRENCY_ANALYSIS=...), overridden by the organization's AI settings. */
export function concurrencyFromEnv(env: Record<string, string | undefined> = process.env): Concurrency {
  const out = { ...DEFAULT_CONCURRENCY };
  for (const lane of LANES) {
    const v = Number(env[`JOB_CONCURRENCY_${lane.toUpperCase()}`]);
    if (Number.isInteger(v) && v >= CONCURRENCY_BOUNDS[0] && v <= CONCURRENCY_BOUNDS[1]) out[lane] = v;
  }
  return out;
}
