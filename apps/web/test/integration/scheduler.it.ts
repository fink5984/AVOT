/*
 * The queue and the shared rate limiter against a real database. The jobs of other specs in the same test database are
 * cancelled first (claims are global by design), so run it only on a test database.
 */
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { storage } from "@/server/storage";
import { claimLane, enqueueJob, finishJob, heartbeatJob, JobDeferred, recoverStaleJobs } from "@/server/jobs/queue";
import { PRIORITY } from "@/server/jobs/lanes";
import { runJob, tick, laneLimits } from "@/server/jobs/worker";
import { acquireSlot, coolDown, releaseSlot, CostLimitReached, type AcquireInput } from "@/server/ai/limiter";
import { PIPELINE_DEFAULTS } from "@/server/ai/pipeline-settings";
import { requestAnalysis, runAnalysis } from "@/server/services/ai-analysis";
import { requestRewrite } from "@/server/services/ai-rewrite";
import { setProviderOverride } from "@/server/ai/providers";
import { setWebSearchOverride } from "@/server/ai/research-providers";
import { ProviderError, type AiProvider, type ProviderRequest, type ProviderResponse } from "@/server/ai/providers/types";
import { AI_FIELD_NAMES } from "@/server/ai/schema";
import { createPhotographedBook, dropStandInPhoto, hasDb, makeOrg } from "./helpers";

const answer = () => ({
  itemType: { value: "BOOK", confidence: "high", note: null },
  identification: { summary: "ספר", existingTitleCheck: "matches", conflicts: [] },
  fields: Object.fromEntries(AI_FIELD_NAMES.map((k) => [k, { status: "unknown", value: null, confidence: null, source: null, imageIds: [], note: null }])),
  findings: [],
  catalog: { headline: "ספר", description: "ספר.", boldPhrases: [], confidence: "low" },
  imagesReviewed: [],
  requiresReview: [],
  warnings: [],
});

class Slow implements AiProvider {
  readonly name = "openai" as const;
  readonly model = "gpt-5.4-mini";
  calls: { schema: string; at: number }[] = [];
  delayMs = 0;
  fail: ((n: number) => ProviderError | null) | null = null;
  async generate(req: ProviderRequest): Promise<ProviderResponse> {
    this.calls.push({ schema: req.schemaName, at: Date.now() });
    const err = this.fail?.(this.calls.length);
    if (err) throw err;
    await new Promise((r) => setTimeout(r, req.schemaName === "catalog_patch" ? 50 : this.delayMs));
    const body = req.schemaName === "catalog_patch" ? { ops: [{ field: "bibliographicNotes", op: "add", target: null, anchor: null, content: "תוספת של העורך.", boldPhrases: [], reason: null }] } : answer();
    return { text: JSON.stringify(body), usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50, reasoningTokens: 0, extraReasoningTokens: 0 }, model: this.model, requestId: null, finish: "completed" };
  }
}

describe.skipIf(!hasDb)("scheduler and shared rate limiter", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  const fake = new Slow();
  const saved = { ...process.env };

  beforeAll(async () => {
    process.env.OPENAI_API_KEY = "sk-it-not-used";
    process.env.BOOK_AI_PROVIDER = "openai";
    process.env.BOOK_AI_PIPELINE = "1";
    ctx = await makeOrg("sched");
    setProviderOverride(fake);
    setWebSearchOverride(async () => ({ text: JSON.stringify({ sources: [], summary: "", contradictions: [], requiresVerification: [], inaccessible: [] }), citations: [], searched: [], searches: 0, hostOnly: false, usage: null, model: fake.model, requestId: null }));
  });
  beforeEach(async () => {
    await db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "CANCELLED" } });
    await db.inventoryAnalysis.updateMany({ where: { status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "FAILED" } });
    fake.calls = [];
    fake.delayMs = 0;
    fake.fail = null;
  });
  afterAll(() => {
    setProviderOverride(null);
    setWebSearchOverride(null);
    process.env = saved;
  });

  const job = (type: "AI_ANALYZE" | "AI_REWRITE", priority?: number) => enqueueJob({ organizationId: ctx.org.id, type, payload: { analysisId: randomUUID() }, priority });

  it("lane limits hold across workers claiming at the same moment; no job is claimed twice", async () => {
    for (let i = 0; i < 10; i++) await job("AI_ANALYZE", PRIORITY.manualAnalysis);
    for (let i = 0; i < 5; i++) await job("AI_REWRITE", PRIORITY.focusedFix);
    const claims = await Promise.all(Array.from({ length: 6 }, (_, w) => claimLane("analysis", 4, `worker-${w}`)));
    const ids = claims.flat().map((j) => j.id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    // ten analyses are waiting, but the editor's fixes have their own slots
    expect(await claimLane("interactive", 2, "w1")).toHaveLength(2);
    expect(await claimLane("interactive", 2, "w2")).toHaveLength(0);
    await finishJob(claims.flat()[0]!, "SUCCEEDED");
    expect(await claimLane("analysis", 4, "w3")).toHaveLength(1);
  });

  it("order: by urgency, and only one backfill job at a time", async () => {
    const back1 = await job("AI_ANALYZE", PRIORITY.backfill);
    await job("AI_ANALYZE", PRIORITY.backfill);
    const auto = await job("AI_ANALYZE", PRIORITY.autoAnalysis);
    const manual = await job("AI_ANALYZE", PRIORITY.manualAnalysis);
    const first = await claimLane("analysis", 1, "w");
    expect(first[0]!.id).toBe(manual.id);
    await finishJob(first[0]!, "SUCCEEDED");
    const next = await claimLane("analysis", 4, "w");
    expect(next.map((j) => j.id)).toEqual([auto.id, back1.id]);
  });

  it("a dead worker's lease expires, another takes the job, and the dead one can write nothing", async () => {
    await job("AI_ANALYZE");
    const [mine] = await claimLane("analysis", 1, "dead", 60_000);
    expect(await heartbeatJob(mine!)).toBe(true);
    await db.job.update({ where: { id: mine!.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    expect(await recoverStaleJobs()).toBeGreaterThanOrEqual(1);
    const [theirs] = await claimLane("analysis", 1, "alive");
    expect(theirs!.id).toBe(mine!.id);
    expect(theirs!.attempts).toBe(2);
    expect(theirs!.lockToken).not.toBe(mine!.lockToken);
    expect(await heartbeatJob(mine!)).toBe(false);
    expect(await finishJob(mine!, "SUCCEEDED")).toBe(false);
    expect((await db.job.findUniqueOrThrow({ where: { id: mine!.id } })).status).toBe("RUNNING");
  });

  const acquire = (over: Partial<AcquireInput> = {}): AcquireInput => ({ organizationId: ctx.org.id, limitKey: "test:quota", provider: "openai", model: "m", purpose: "final", category: "analysis", estimatedTokens: 1000, timeoutMs: 60_000, limits: { ...PIPELINE_DEFAULTS.limits, maxConcurrentRequests: 4, requestsPerMinute: 100, interactiveReserve: 2 }, ...over });

  it("the quota: reserved room for fixes, requests per minute, cooldown after 429, the daily cost cap", async () => {
    const savedSwitch = process.env.BOOK_AI_RATE_LIMIT;
    delete process.env.BOOK_AI_RATE_LIMIT;
    try {
      const key = `test:${randomUUID()}`;
      const a = await acquireSlot(acquire({ limitKey: key }), { canDefer: true, maxWaitMs: 10 });
      const b = await acquireSlot(acquire({ limitKey: key }), { canDefer: true, maxWaitMs: 10 });
      // analyses may not use the two reserved slots
      await expect(acquireSlot(acquire({ limitKey: key }), { canDefer: true, maxWaitMs: 10 })).rejects.toBeInstanceOf(JobDeferred);
      const fix = await acquireSlot(acquire({ limitKey: key, category: "interactive" }), { canDefer: true, maxWaitMs: 10 });
      for (const s of [a, b, fix]) await releaseSlot(s, { ok: true, inputTokens: 10, outputTokens: 5, costUsd: 0.5 });
      await expect(acquireSlot(acquire({ limitKey: key, limits: { ...acquire().limits, requestsPerMinute: 3 } }), { canDefer: true, maxWaitMs: 10 })).rejects.toThrow(/לדקה/);
      await coolDown(key, 60_000, "429");
      await expect(acquireSlot(acquire({ limitKey: key, category: "interactive" }), { canDefer: true, maxWaitMs: 10 })).rejects.toBeInstanceOf(JobDeferred);
      await expect(acquireSlot(acquire({ limitKey: `${key}x`, limits: { ...acquire().limits, dailyCostUsd: 1 } }), { canDefer: true })).rejects.toBeInstanceOf(CostLimitReached);
    } finally {
      process.env.BOOK_AI_RATE_LIMIT = savedSwitch;
    }
  });

  async function book() {
    const { item } = await createPhotographedBook(ctx.editor, { title: `ספר ${randomUUID().slice(0, 6)}` });
    await dropStandInPhoto(item.id);
    const key = `orgs/${ctx.org.id}/it-sched/${item.id}.jpg`;
    const jpg = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 210, g: 190, b: 160 } } }).jpeg().toBuffer();
    await storage().putBuffer(key, jpg, "image/jpeg");
    await db.photoAsset.create({ data: { organizationId: ctx.org.id, inventoryItemId: item.id, category: "TITLE_PAGE", captureId: randomUUID(), source: "SIMULATOR", sequence: 1, sortOrder: 1, capturedAt: new Date(), files: { create: [{ role: "PRIMARY", originalFilename: "a.jpg", mimeType: "image/jpeg", extension: "jpg", sizeBytes: jpg.length, sha256: "0".repeat(64), storageKey: key, uploadStatus: "VERIFIED" }] } } });
    return item;
  }

  it("a 429 puts the job back without holding its slot; the retry completes", async () => {
    const item = await book();
    fake.fail = (n) => (n === 1 ? new ProviderError("rate_limit", "429", { retryAfterMs: 30_000 }) : null);
    const r = await requestAnalysis(ctx.editor, item.id, { requestKey: randomUUID() });
    const [claimed] = await claimLane("analysis", 4, "w");
    await runJob(claimed!);
    const waiting = await db.job.findUniqueOrThrow({ where: { id: claimed!.id } });
    expect(waiting).toMatchObject({ status: "QUEUED", attempts: 0, deferrals: 1 });
    expect(waiting.runAfter.getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect((await db.inventoryAnalysis.findUniqueOrThrow({ where: { id: r.runId } })).status).toBe("QUEUED");
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).aiStatus).toBe("QUEUED");
    await db.job.update({ where: { id: waiting.id }, data: { runAfter: new Date(Date.now() - 1000) } });
    await db.aiCooldown.deleteMany({});
    const [again] = await claimLane("analysis", 4, "w");
    await runJob(again!);
    expect((await db.inventoryAnalysis.findUniqueOrThrow({ where: { id: r.runId } })).status).toBe("COMPLETED");
  }, 60_000);

  it("a worker that dies in the middle of an analysis: the next claim takes the run over and finishes it once", async () => {
    const item = await book();
    const r = await requestAnalysis(ctx.editor, item.id, { requestKey: randomUUID() });
    const [first] = await claimLane("analysis", 4, "dies");
    // it started and then vanished: RUNNING run holding the first token
    await db.inventoryAnalysis.update({ where: { id: r.runId }, data: { status: "RUNNING", startedAt: new Date(), lockToken: first!.lockToken, updatedAt: new Date() } });
    await db.job.update({ where: { id: first!.id }, data: { leaseExpiresAt: new Date(Date.now() - 1) } });
    await recoverStaleJobs();
    const [second] = await claimLane("analysis", 4, "lives");
    await runJob(second!);
    expect((await db.inventoryAnalysis.findUniqueOrThrow({ where: { id: r.runId } })).status).toBe("COMPLETED");
    // the dead one coming back finds nothing to do
    await runAnalysis(r.runId, first!).catch(() => undefined);
    expect(await db.auditLog.count({ where: { inventoryItemId: item.id, action: "ai.completed" } })).toBe(1);
  }, 60_000);

  it("MEASURED: ten books queued and then an editor's fix - the fix finishes long before the queue is done", async () => {
    const books = [];
    for (let i = 0; i < 10; i++) books.push(await book());
    // one analysed book to correct
    const done = await book();
    const first = await requestAnalysis(ctx.editor, done.id, { requestKey: randomUUID() });
    await runAnalysis(first.runId, (await claimLane("analysis", 1, "setup"))[0]!);
    await db.job.updateMany({ where: { status: "RUNNING" }, data: { status: "SUCCEEDED" } });
    fake.delayMs = 1500;
    fake.calls = [];
    const started = Date.now();
    for (const b of books) await requestAnalysis(ctx.editor, b.id, { requestKey: randomUUID() });
    const fix = await requestRewrite(ctx.editor, done.id, { mode: "patch", additions: "תוספת" });
    const limits = await laneLimits();
    let fixAt: number | null = null;
    let doneAll = false;
    let peak = 0;
    while (!doneAll && Date.now() - started < 120_000) {
      await tick("measure");
      await new Promise((r) => setTimeout(r, 100));
      peak = Math.max(peak, await db.job.count({ where: { status: "RUNNING", type: "AI_ANALYZE" } }));
      if (!fixAt && (await db.inventoryAnalysis.findUniqueOrThrow({ where: { id: fix.runId } })).status === "COMPLETED") fixAt = Date.now() - started;
      doneAll = (await db.inventoryAnalysis.count({ where: { inventoryItemId: { in: books.map((b) => b.id) }, status: "COMPLETED" } })) === 10;
    }
    const total = Date.now() - started;
    process.stdout.write(`MEASURE queue: fix done after ${fixAt} ms; 10 analyses (${fake.delayMs} ms model time each) done after ${total} ms; peak running analyses ${peak} (limit ${limits.analysis})\n`);
    expect(doneAll).toBe(true);
    expect(peak).toBeLessThanOrEqual(limits.analysis);
    expect(peak).toBeGreaterThan(1);
    expect(fixAt!).toBeLessThan(total / 2);
    // sequentially these ten would need at least 15 seconds of model time alone
    expect(total).toBeLessThan(10 * fake.delayMs + 5000);
  }, 180_000);
});
