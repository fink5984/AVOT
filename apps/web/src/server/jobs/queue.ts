import "server-only";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { Prisma, type Job, type JobType } from "@prisma/client";
import { db, type Tx } from "../db";
import { asJson } from "../json";
import { LANE_TYPES, MAX_AGE_BOOST, MAX_DEFERRALS, MAX_RUNNING_BACKFILL, PRIORITY, TYPE_PRIORITY, maxAttempts, type Lane } from "./lanes";

/*
 * The job queue on PostgreSQL (no external broker).
 *
 *  claim      one transaction per lane under an advisory lock: count the live RUNNING jobs of the lane (all instances),
 *             then take the free number of QUEUED jobs with FOR UPDATE SKIP LOCKED, by effective priority.
 *  ownership  every claim gets a new lockToken and a lease. The holder heartbeats; only the holder can finish or defer.
 *             A worker that stopped heartbeating (crash, freeze) loses the job: recoverStale puts it back, and its late
 *             writes are refused because the token no longer matches (fencing).
 *
 * Prisma stores UTC in "timestamp without time zone" columns, so raw SQL compares with now() AT TIME ZONE 'UTC'.
 */

export const LEASE_MS = 120_000;
export const HEARTBEAT_MS = 20_000;
/** jobs claimed by an older version (no lease) or created RUNNING by an inline runner are stale after this */
export const LEGACY_STALE_MS = 15 * 60 * 1000;

export const WORKER_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

/** Thrown by a job that cannot proceed yet: back to the queue after the delay, without counting a failed attempt. */
export class JobDeferred extends Error {
  constructor(
    readonly retryAfterMs: number,
    readonly waitReason: string,
  ) {
    super(waitReason);
  }
}

/** The claim of a job was lost (lease expired and another worker took it): this execution must write nothing more. */
export class LeaseLost extends Error {
  constructor() {
    super("הנעילה על המשימה אבדה: תהליך אחר ממשיך אותה");
  }
}

const UTC_NOW = Prisma.sql`(now() AT TIME ZONE 'UTC')`;

/**
 * A Date as a raw-query parameter. Prisma sends it as "timestamptz", which a comparison or an assignment to a
 * "timestamp" column converts with the SESSION time zone: on a server that is not in UTC a lease would last hours too
 * long. Every date of a raw query goes through this.
 */
export const utc = (d: Date) => Prisma.sql`(${d}::timestamptz AT TIME ZONE 'UTC')`;

const priorityCase = Prisma.raw(
  `COALESCE("priority", CASE "type"::text ${Object.entries(TYPE_PRIORITY)
    .map(([t, p]) => `WHEN '${t}' THEN ${Number(p)}`)
    .join(" ")} ELSE 0 END)`,
);

/** Claims up to the free slots of one lane. `limit` is the lane's concurrency across every instance. */
export async function claimLane(lane: Lane, limit: number, workerId = WORKER_ID, leaseMs = LEASE_MS): Promise<Job[]> {
  if (limit <= 0) return [];
  const types = Prisma.join(LANE_TYPES[lane].map((t) => Prisma.sql`${t}::"JobType"`));
  const waiting = await db.$queryRaw<{ n: number }[]>`
    SELECT 1 AS n FROM "Job" WHERE status = 'QUEUED' AND "runAfter" <= ${UTC_NOW} AND type IN (${types}) LIMIT 1`;
  if (!waiting.length) return [];
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`avot-job-lane:${lane}`}))`;
    const running = await tx.$queryRaw<{ n: number; backfill: number }[]>`
      SELECT count(*)::int AS n, count(*) FILTER (WHERE "priority" <= ${PRIORITY.backfill})::int AS backfill FROM "Job"
      WHERE status = 'RUNNING' AND type IN (${types})
        AND ("leaseExpiresAt" > ${UTC_NOW} OR ("leaseExpiresAt" IS NULL AND "lockedAt" > ${utc(new Date(Date.now() - LEGACY_STALE_MS))}))`;
    const free = limit - (running[0]?.n ?? 0);
    if (free <= 0) return [];
    const backfillRoom = lane === "analysis" ? Math.max(0, MAX_RUNNING_BACKFILL - (running[0]?.backfill ?? 0)) : free;
    const candidates = await tx.$queryRaw<{ id: string; low: boolean }[]>`
      SELECT id, (COALESCE("priority", 1000) <= ${PRIORITY.backfill}) AS low FROM "Job"
      WHERE status = 'QUEUED' AND "runAfter" <= ${UTC_NOW} AND type IN (${types})
      ORDER BY (${priorityCase} + LEAST(GREATEST(FLOOR(EXTRACT(EPOCH FROM (${UTC_NOW} - "runAfter")) / 60), 0), ${MAX_AGE_BOOST})) DESC, "createdAt" ASC
      LIMIT ${free + MAX_RUNNING_BACKFILL + 4}
      FOR UPDATE SKIP LOCKED`;
    let low = 0;
    const take: string[] = [];
    for (const c of candidates) {
      if (take.length >= free) break;
      if (c.low && ++low > backfillRoom) continue;
      take.push(c.id);
    }
    const claimed: Job[] = [];
    for (const id of take) {
      const token = randomUUID();
      await tx.$executeRaw`
        UPDATE "Job" SET status = 'RUNNING', "lockedAt" = ${utc(new Date())}, "startedAt" = ${utc(new Date())}, attempts = attempts + 1,
          "lockToken" = ${token}::uuid, "lockedBy" = ${workerId}, "leaseExpiresAt" = ${utc(new Date(Date.now() + leaseMs))}, "waitReason" = NULL
        WHERE id = ${id}::uuid`;
      claimed.push(await tx.job.findUniqueOrThrow({ where: { id } }));
    }
    return claimed;
  });
}

/** Extends the lease. false = the job is no longer ours. */
export async function heartbeatJob(job: Pick<Job, "id" | "lockToken">, leaseMs = LEASE_MS): Promise<boolean> {
  const r = await db.job.updateMany({
    where: { id: job.id, status: "RUNNING", ...(job.lockToken ? { lockToken: job.lockToken } : {}) },
    data: { lockedAt: new Date(), ...(job.lockToken ? { leaseExpiresAt: new Date(Date.now() + leaseMs) } : {}) },
  });
  return r.count === 1;
}

/** Success / final failure. Only the holder of the claim can write it. */
export async function finishJob(job: Pick<Job, "id" | "lockToken">, status: "SUCCEEDED" | "FAILED", error: string | null = null): Promise<boolean> {
  const r = await db.job.updateMany({
    where: { id: job.id, ...(job.lockToken ? { lockToken: job.lockToken } : {}) },
    data: { status, finishedAt: new Date(), error: error?.slice(0, 1000) ?? null, leaseExpiresAt: null, waitReason: null },
  });
  return r.count === 1;
}

/** A failed attempt that may be repeated: back to the queue after a delay. */
export async function retryJob(job: Pick<Job, "id" | "lockToken">, delayMs: number, error: string) {
  await db.job.updateMany({
    where: { id: job.id, ...(job.lockToken ? { lockToken: job.lockToken } : {}) },
    data: { status: "QUEUED", runAfter: new Date(Date.now() + delayMs), error: error.slice(0, 1000), lockToken: null, leaseExpiresAt: null },
  });
}

/** Back to the queue without counting the attempt. false = deferred too many times (the caller fails it). */
export async function deferJob(job: Pick<Job, "id" | "lockToken" | "deferrals" | "attempts">, delayMs: number, waitReason: string, max: number = MAX_DEFERRALS): Promise<boolean> {
  if (job.deferrals >= max) return false;
  await db.job.updateMany({
    where: { id: job.id, ...(job.lockToken ? { lockToken: job.lockToken } : {}) },
    data: { status: "QUEUED", runAfter: new Date(Date.now() + delayMs), attempts: Math.max(0, job.attempts - 1), deferrals: { increment: 1 }, waitReason: waitReason.slice(0, 300), error: null, lockToken: null, leaseExpiresAt: null },
  });
  return true;
}

/** Abandoned claims go back to the queue; one that already used all its attempts is failed. */
export async function recoverStaleJobs(): Promise<number> {
  const now = new Date();
  const stale = await db.job.findMany({
    where: { status: "RUNNING", OR: [{ leaseExpiresAt: { lt: now } }, { leaseExpiresAt: null, lockedAt: { lt: new Date(now.getTime() - LEGACY_STALE_MS) } }] },
    select: { id: true, type: true, attempts: true, lockToken: true },
    take: 100,
  });
  let n = 0;
  for (const j of stale) {
    const exhausted = j.attempts >= maxAttempts(j.type) + 1;
    const r = await db.job.updateMany({
      where: { id: j.id, status: "RUNNING", lockToken: j.lockToken, OR: [{ leaseExpiresAt: { lt: now } }, { leaseExpiresAt: null }] },
      data: exhausted
        ? { status: "FAILED", finishedAt: now, error: "המשימה נקטעה שוב ושוב", lockToken: null, leaseExpiresAt: null }
        : { status: "QUEUED", lockToken: null, leaseExpiresAt: null, waitReason: "המשימה נקטעה (הפעלה מחדש) וממתינה להמשך" },
    });
    n += r.count;
  }
  return n;
}

let kicker: (() => void) | null = null;
export function onEnqueue(fn: () => void) {
  kicker = fn;
}
/** Wakes the local scheduler (a person is waiting): it does not wait for the next poll. */
export function kickQueue() {
  if (kicker) setTimeout(kicker, 50).unref?.();
}

/**
 * Adds a job. With `dedupe`, an identical QUEUED job (same type + the given payload field) is not added again; a
 * RUNNING one is, because it may hold older data.
 */
export async function enqueueJob(
  input: { organizationId: string; type: JobType; payload: Record<string, unknown>; priority?: number; createdById?: string | null; dedupe?: string; delayMs?: number },
  tx: Tx = db,
) {
  if (input.dedupe) {
    const same = await tx.job.findFirst({
      where: { type: input.type, status: "QUEUED", payload: { path: [input.dedupe], equals: input.payload[input.dedupe] as string } },
      select: { id: true },
    });
    if (same) return same;
  }
  const job = await tx.job.create({
    data: {
      organizationId: input.organizationId,
      type: input.type,
      payload: asJson(input.payload),
      priority: input.priority ?? null,
      createdById: input.createdById ?? null,
      ...(input.delayMs ? { runAfter: new Date(Date.now() + input.delayMs) } : {}),
    },
    select: { id: true },
  });
  kickQueue();
  return job;
}
