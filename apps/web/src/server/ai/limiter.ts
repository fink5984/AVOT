import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { AppError } from "../errors";
import { JobDeferred, utc } from "../jobs/queue";
import type { PipelineSettings } from "./pipeline-settings";

/*
 * The one rate limiter of every provider call - analyses, focused fixes, web research, the lot description and the
 * local backfill script. The state is the AiCall ledger in the database, so several server instances and a script on a
 * developer's computer share one quota.
 *
 *  per provider + model + key: concurrent requests, requests per minute, tokens per minute, and a cooldown after 429.
 *  focused fixes ("interactive") keep reserved concurrency; backfill gets only a share of every limit and waits while
 *  anything interactive is queued. A daily cost cap (organization) stops new calls.
 *
 * A call that would have to wait long does not hold a worker slot: it throws JobDeferred and the job returns to the queue.
 */

export type CallCategory = "interactive" | "analysis" | "backfill";

export class CostLimitReached extends AppError {
  readonly noRetry = true;
  constructor(message: string) {
    super("CONFLICT", message, { code: "COST_LIMIT" });
  }
}

export const limitKeyOf = (provider: string, model: string, apiKey: string) => `${provider}:${model}:${createHash("sha256").update(apiKey).digest("hex").slice(0, 8)}`;

export interface AcquireInput {
  organizationId: string;
  limitKey: string;
  provider: string;
  model: string;
  purpose: string;
  category: CallCategory;
  estimatedTokens: number;
  /** longest time the call may be running (its lease against concurrency) */
  timeoutMs: number;
  limits: PipelineSettings["limits"];
  runId?: string | null;
  jobId?: string | null;
  inventoryItemId?: string | null;
  attempt?: number;
}

/** how long a call may wait in place before the job is put back in the queue instead */
export const INLINE_WAIT_MS = 15_000;

/** the limiter is switched off only for automated tests */
const disabled = () => process.env.BOOK_AI_RATE_LIMIT === "off";

type Verdict = { id: string } | { waitMs: number; reason: string };

async function tryAcquire(a: AcquireInput): Promise<Verdict> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`avot-ai-limit:${a.limitKey}`}))`;
    const now = Date.now();
    if (!disabled()) {
      const cooldown = await tx.aiCooldown.findUnique({ where: { limitKey: a.limitKey } });
      if (cooldown && cooldown.until.getTime() > now) return { waitMs: cooldown.until.getTime() - now, reason: cooldown.reason ?? "ממתין למכסת הספק" };
    }
    if (a.limits.dailyCostUsd !== null) {
      const dayStart = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
      const spent = await tx.aiCall.aggregate({ where: { organizationId: a.organizationId, startedAt: { gte: dayStart } }, _sum: { costUsd: true } });
      if (Number(spent._sum.costUsd ?? 0) >= a.limits.dailyCostUsd) {
        throw new CostLimitReached(`תקרת העלות היומית ל-AI (${a.limits.dailyCostUsd}$) נוצלה. מנהל יכול להעלות אותה בהגדרות AI.`);
      }
    }
    if (!disabled()) {
      const share = a.category === "backfill" ? a.limits.backfillShare : 1;
      const maxConcurrent = Math.max(1, Math.floor(a.limits.maxConcurrentRequests * share) - (a.category === "analysis" ? a.limits.interactiveReserve : 0));
      const maxRpm = Math.max(1, Math.floor(a.limits.requestsPerMinute * share));
      const maxTpm = Math.max(1000, Math.floor(a.limits.tokensPerMinute * share));
      const inFlight = await tx.aiCall.count({ where: { limitKey: a.limitKey, finishedAt: null, leaseUntil: { gt: new Date(now) }, ...(a.category === "analysis" ? { category: { not: "interactive" } } : {}) } });
      if (inFlight >= maxConcurrent) return { waitMs: 3000, reason: "ממתין לפינוי בקשה מקבילה לספק" };
      const recent = await tx.$queryRaw<{ n: number; tokens: number; oldest: Date | null }[]>`
        SELECT count(*)::int AS n, COALESCE(sum(COALESCE("inputTokens" + "outputTokens", "estimatedTokens")), 0)::float8 AS tokens, min("startedAt") AS oldest
        FROM "AiCall" WHERE "limitKey" = ${a.limitKey} AND "startedAt" > ${utc(new Date(now - 60_000))}`;
      const r = recent[0]!;
      const untilWindow = r.oldest ? Math.max(1000, r.oldest.getTime() + 60_000 - now) : 5000;
      if (r.n >= maxRpm) return { waitMs: untilWindow, reason: "ממתין למכסת הבקשות לדקה של הספק" };
      // one request larger than the whole per-minute budget still goes through on an idle minute
      if (r.n > 0 && r.tokens + a.estimatedTokens > maxTpm) return { waitMs: untilWindow, reason: "ממתין למכסת הטוקנים לדקה של הספק" };
      if (a.category === "backfill") {
        const busy = await tx.job.count({ where: { status: "QUEUED", type: { in: ["AI_REWRITE", "AI_ANALYZE", "CATALOG_FINALIZE"] }, runAfter: { lte: new Date(now) }, OR: [{ priority: null }, { priority: { gt: 10 } }] } });
        if (busy > 0) return { waitMs: 20_000, reason: "ממתין: יש משימות של משתמשים בתור" };
      }
    }
    const call = await tx.aiCall.create({
      data: {
        organizationId: a.organizationId,
        limitKey: a.limitKey,
        provider: a.provider,
        model: a.model,
        purpose: a.purpose,
        category: a.category,
        runId: a.runId ?? null,
        jobId: a.jobId ?? null,
        inventoryItemId: a.inventoryItemId ?? null,
        attempt: a.attempt ?? 1,
        estimatedTokens: Math.round(a.estimatedTokens),
        leaseUntil: new Date(now + a.timeoutMs + 30_000),
      },
      select: { id: true },
    });
    return { id: call.id };
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Takes a slot for one provider call and returns the ledger id. Short waits happen here; a long one defers the job
 * (`canDefer`), so a waiting analysis never occupies a slot.
 */
export async function acquireSlot(a: AcquireInput, opts: { canDefer: boolean; maxWaitMs?: number } = { canDefer: false }): Promise<string> {
  const deadline = Date.now() + (opts.maxWaitMs ?? (opts.canDefer ? INLINE_WAIT_MS : 120_000));
  for (;;) {
    const v = await tryAcquire(a);
    if ("id" in v) return v.id;
    if (Date.now() + v.waitMs > deadline) {
      if (opts.canDefer) throw new JobDeferred(v.waitMs + Math.floor(Math.random() * 2000), v.reason);
      throw new AppError("CONFLICT", `${v.reason}. נסו שוב בעוד ${Math.ceil(v.waitMs / 1000)} שניות.`, { code: "RATE_LIMITED" });
    }
    await sleep(v.waitMs + Math.floor(Math.random() * 500));
  }
}

export async function releaseSlot(
  id: string,
  r: { ok: boolean; errorKind?: string | null; inputTokens?: number | null; outputTokens?: number | null; costUsd?: number | null; model?: string | null },
) {
  await db.aiCall.update({
    where: { id },
    data: {
      finishedAt: new Date(),
      ok: r.ok,
      errorKind: r.errorKind ?? null,
      inputTokens: r.inputTokens ?? null,
      outputTokens: r.outputTokens ?? null,
      costUsd: r.costUsd === null || r.costUsd === undefined ? null : new Prisma.Decimal(Number(r.costUsd.toFixed(6))),
      ...(r.model ? { model: r.model } : {}),
    },
  });
}

/** The provider asked to slow down: nothing new starts on this quota until the time passed. */
export async function coolDown(limitKey: string, ms: number, reason: string) {
  const until = new Date(Date.now() + Math.min(Math.max(ms, 1000), 6 * 3600_000));
  await db.$executeRaw`
    INSERT INTO "AiCooldown" ("limitKey", "until", "reason", "updatedAt") VALUES (${limitKey}, ${utc(until)}, ${reason.slice(0, 300)}, ${utc(new Date())})
    ON CONFLICT ("limitKey") DO UPDATE SET "until" = GREATEST("AiCooldown"."until", EXCLUDED."until"), "reason" = EXCLUDED."reason", "updatedAt" = EXCLUDED."updatedAt"`;
}

/** Backoff with jitter for network and server errors (attempt 1, 2, 3 ...). */
export function backoffMs(attempt: number, base = 2000, cap = 60_000): number {
  const exp = Math.min(cap, base * 2 ** (attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}
