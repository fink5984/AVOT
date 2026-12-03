import "server-only";
import { createHash } from "node:crypto";
import { Prisma, type InventoryAnalysis, type Job } from "@prisma/client";
import type { z } from "zod";
import { db } from "../db";
import { AppError } from "../errors";
import { asJson } from "../json";
import { log } from "../log";
import { heartbeatJob, JobDeferred, LeaseLost } from "../jobs/queue";
import { MAX_DEFERRALS } from "../jobs/lanes";
import { activeProvider, type AiConfig } from "./config";
import { acquireSlot, backoffMs, coolDown, CostLimitReached, INLINE_WAIT_MS, limitKeyOf, releaseSlot, type CallCategory } from "./limiter";
import { computeCost, type UsageTotals } from "./pricing";
import type { PipelineSettings } from "./pipeline-settings";
import { PIPELINE_DEFAULTS } from "./pipeline-settings";
import type { AiProvider } from "./providers";
import { ProviderError, type ProviderRequest, type ProviderResponse, type ProviderUsage } from "./providers/types";
import { InvalidAnswerError, parseAnswer } from "./schema";
import { estimateTokens } from "./style-examples";
import { imageTokens } from "./capabilities";
import type { ResearchRecord } from "./research-core";

/*
 * Everything one background AI action carries while it runs: the ledger of its provider calls (also the failed ones),
 * the shared rate limit, the retry policy per kind of failure, the checkpoints of finished stages, the real progress
 * shown to users, and the ownership of the run (fencing).
 */

export interface CallRecord {
  stage: string;
  images: string[];
  attempt: number;
  ok: boolean;
  ms: number;
  error?: string;
  errorKind?: string;
  requestId?: string | null;
  model?: string;
  usage?: ProviderResponse["usage"];
}

interface Checkpoint {
  v: 1;
  inputHash: string;
  stages: Record<string, { hash: string; value: unknown; at: string }>;
  ledger?: { calls: CallRecord[]; totals: UsageTotals; reasoningTokens: number; researchCostUsd: number; usageReported: boolean; model: string | null };
}

export interface ProgressInfo {
  /** queued | images | understand | research | market | compose | gallery | crops | design | save | retry | quota */
  stage: string;
  detail?: string | null;
  done?: number;
  total?: number;
  waitingUntil?: string | null;
  at: string;
}

const emptyTotals = (): UsageTotals => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, extraReasoningTokens: 0 });

export const REPAIR_NOTE = (problem: string) => `\n\n# תיקון\nהתשובה הקודמת לא הייתה תקינה (${problem.slice(0, 300)}). החזר את התשובה המלאה כ-JSON תקין בדיוק לפי הסכמה, ללא טקסט נוסף.`;

export const hashOf = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 20);

/** Estimated input tokens of a request, for the rate limiter and the budget check. */
export function estimateRequestTokens(provider: "openai" | "gemini", req: Pick<ProviderRequest, "instructions" | "userText" | "images" | "schema">, openaiHighDetail = "original"): number {
  const images = req.images.reduce((s, i) => s + imageTokens(provider, { width: i.width ?? 1600, height: i.height ?? 1600, detail: i.detail }, openaiHighDetail), 0);
  return estimateTokens(req.instructions) + estimateTokens(req.userText) + estimateTokens(JSON.stringify(req.schema ?? {})) + images;
}

export class RunContext {
  calls: CallRecord[] = [];
  /** external research of the run and what its web searches + tokens cost */
  research: ResearchRecord | null = null;
  researchCostUsd = 0;
  totals: UsageTotals = emptyTotals();
  reasoningTokens = 0;
  usageReported = true;
  model: string | null = null;
  settings: PipelineSettings = PIPELINE_DEFAULTS;
  category: CallCategory = "analysis";
  /** set when the heartbeat finds that another worker owns the run now */
  lost = false;
  private checkpoint: Checkpoint | null = null;

  constructor(
    readonly run: InventoryAnalysis,
    readonly job: Job | null,
    readonly cfg: AiConfig,
    readonly provider: AiProvider,
  ) {}

  get limitKey() {
    let key = "none";
    try {
      key = activeProvider(this.cfg).apiKey;
    } catch {
      /* a test provider without a configured key */
    }
    return limitKeyOf(this.provider.name, this.provider.model, key);
  }

  /** Proof of life for the run and its job; throws when this worker no longer owns them. */
  async heartbeat() {
    const r = await db.inventoryAnalysis.updateMany({ where: { id: this.run.id, ...(this.run.lockToken ? { lockToken: this.run.lockToken } : {}) }, data: { updatedAt: new Date() } });
    if (r.count !== 1) {
      this.lost = true;
      throw new LeaseLost();
    }
    // only a claimed job (lease token) can be lost; a job run directly (inline runner, tests) is just touched
    const ours = this.job ? await heartbeatJob(this.job).catch(() => true) : true;
    if (this.job?.lockToken && !ours) {
      this.lost = true;
      throw new LeaseLost();
    }
  }

  async progress(stage: string, extra: Omit<ProgressInfo, "stage" | "at"> = {}) {
    const info: ProgressInfo = { stage, at: new Date().toISOString(), ...extra };
    await db.inventoryAnalysis.updateMany({ where: { id: this.run.id }, data: { progress: asJson(info), updatedAt: new Date() } });
  }

  add(r: Pick<ProviderResponse, "model" | "usage">) {
    this.model = r.model;
    if (!r.usage) {
      this.usageReported = false;
      return;
    }
    this.addUsage(r.usage);
  }

  private addUsage(u: ProviderUsage) {
    this.totals.inputTokens += u.inputTokens;
    this.totals.cachedInputTokens += u.cachedInputTokens;
    this.totals.outputTokens += u.outputTokens;
    this.totals.extraReasoningTokens += u.extraReasoningTokens;
    this.reasoningTokens += u.reasoningTokens;
  }

  private spentUsd() {
    const cost = computeCost(this.provider.model, this.totals, { usageReported: this.usageReported });
    return (cost.costUsd ?? 0) + this.researchCostUsd;
  }

  usageColumns() {
    const paid = this.calls.some((c) => c.ok || c.usage);
    const cost = computeCost(this.provider.model, paid ? this.totals : null, { usageReported: this.usageReported });
    const total = cost.costUsd === null ? (this.researchCostUsd > 0 ? this.researchCostUsd : null) : cost.costUsd + this.researchCostUsd;
    return {
      requestCount: this.calls.length,
      inputTokens: this.totals.inputTokens,
      cachedInputTokens: this.totals.cachedInputTokens,
      outputTokens: this.totals.outputTokens + this.totals.extraReasoningTokens,
      reasoningTokens: this.reasoningTokens,
      costUsd: total === null ? null : new Prisma.Decimal(Number(total.toFixed(6))),
      // web-search prices are list-price estimates
      costEstimated: cost.estimated || this.researchCostUsd > 0,
      price: cost.price,
    };
  }

  private assertBudget() {
    const l = this.settings.limits;
    if (this.calls.length >= l.maxRunCalls) throw new AppError("CONFLICT", `ההרצה הגיעה למגבלת ${l.maxRunCalls} קריאות לספק ונעצרה`);
    if (l.maxRunCostUsd !== null && this.spentUsd() >= l.maxRunCostUsd) throw new CostLimitReached(`ההרצה הגיעה לתקרת העלות להרצה אחת (${l.maxRunCostUsd}$) ונעצרה`);
  }

  /** A slot of the shared quota around any provider request (the web search of the research too). */
  async metered<T extends { model: string; usage: ProviderUsage | null }>(purpose: string, estimatedTokens: number, timeoutMs: number, fn: () => Promise<T>, attempt = 1, extraCost: (r: T) => number = () => 0): Promise<T> {
    const slot = await acquireSlot(
      {
        organizationId: this.run.organizationId,
        limitKey: this.limitKey,
        provider: this.provider.name,
        model: this.provider.model,
        purpose,
        category: this.category,
        estimatedTokens,
        timeoutMs,
        limits: this.settings.limits,
        runId: this.run.id,
        jobId: this.job?.id ?? null,
        inventoryItemId: this.run.inventoryItemId,
        attempt,
      },
      { canDefer: this.canDefer },
    );
    // a long call keeps proving it is alive
    const beat = setInterval(() => void this.heartbeat().catch(() => undefined), 20_000);
    try {
      const res = await fn();
      const u = res.usage;
      const cost = u ? computeCost(res.model, u, { usageReported: true }).costUsd : null;
      await releaseSlot(slot, { ok: true, inputTokens: u?.inputTokens, outputTokens: u ? u.outputTokens + u.extraReasoningTokens : null, costUsd: cost === null ? extraCost(res) || null : cost + extraCost(res), model: res.model });
      return res;
    } catch (err) {
      const u = err instanceof ProviderError ? (err.opts.usage ?? null) : null;
      await releaseSlot(slot, {
        ok: false,
        errorKind: err instanceof ProviderError ? err.kind : "error",
        inputTokens: u?.inputTokens,
        outputTokens: u ? u.outputTokens + u.extraReasoningTokens : null,
        costUsd: u ? computeCost(this.provider.model, u, { usageReported: true }).costUsd : null,
      });
      throw err;
    } finally {
      clearInterval(beat);
    }
  }

  get canDefer() {
    return !!this.job && this.settings.recovery.autoRetry && (this.job.deferrals ?? 0) < MAX_DEFERRALS;
  }

  /**
   * One structured provider call. What happens on failure depends on its kind:
   *  rate limit (429)   the quota cools down; a short wait here, a long one puts the job back in the queue
   *  server / network   backoff with jitter, then back to the queue
   *  truncated          the output budget is raised once (up to the model's ceiling); then the caller splits the stage
   *  timeout            one repeat; then the caller splits the stage
   *  invalid answer     one repeat that says what was wrong
   *  quota              stop: an administrator has to act
   */
  async call<T>(stage: string, req: ProviderRequest, validator: z.ZodType<T, z.ZodTypeDef, unknown>, opts: { outputCeiling?: number } = {}): Promise<T> {
    let request = req;
    let invalidRepeats = 0;
    let raised = false;
    let timeouts = 0;
    for (let attempt = 1; ; attempt++) {
      await this.heartbeat();
      this.assertBudget();
      const started = Date.now();
      const rec: CallRecord = { stage, images: request.images.map((i) => i.id), attempt, ok: false, ms: 0 };
      try {
        const res = await this.metered(stage, estimateRequestTokens(this.provider.name, request, this.cfg.BOOK_AI_OPENAI_DETAIL), request.timeoutMs, () => this.provider.generate(request), attempt);
        this.calls.push(rec);
        rec.ms = Date.now() - started;
        rec.requestId = res.requestId;
        rec.model = res.model;
        rec.usage = res.usage;
        this.add(res); // paid for, whether or not the answer is usable
        const parsed = parseAnswer(res.text, validator);
        rec.ok = true;
        await this.persistLedger();
        return parsed;
      } catch (err) {
        if (err instanceof JobDeferred || err instanceof LeaseLost || err instanceof CostLimitReached) throw err;
        if (!this.calls.includes(rec)) this.calls.push(rec);
        rec.ms = Date.now() - started;
        rec.error = err instanceof Error ? err.message.slice(0, 500) : String(err);
        rec.errorKind = err instanceof ProviderError ? err.kind : err instanceof InvalidAnswerError ? "invalid_answer" : "error";
        if (err instanceof ProviderError && err.opts.usage) {
          rec.usage = err.opts.usage;
          this.addUsage(err.opts.usage);
        }
        await this.persistLedger();

        if (err instanceof InvalidAnswerError && invalidRepeats < 1) {
          invalidRepeats++;
          request = { ...req, maxOutputTokens: request.maxOutputTokens, userText: req.userText + REPAIR_NOTE(err.message) };
          continue;
        }
        if (!(err instanceof ProviderError)) throw err;
        if (err.kind === "truncated") {
          const ceiling = opts.outputCeiling ?? request.maxOutputTokens;
          if (!raised && request.maxOutputTokens < ceiling) {
            raised = true;
            request = { ...request, maxOutputTokens: Math.min(ceiling, request.maxOutputTokens * 2) };
            continue;
          }
          throw err;
        }
        if (err.kind === "quota") {
          await coolDown(this.limitKey, 3600_000, "מכסת השימוש או החיוב אצל הספק נוצלה");
          throw err;
        }
        if (err.kind === "rate_limit") {
          const wait = err.opts.retryAfterMs ?? backoffMs(attempt, 10_000, 120_000);
          await coolDown(this.limitKey, wait, "הספק ביקש להאט (429)");
          if (wait > INLINE_WAIT_MS && this.canDefer) throw new JobDeferred(wait, "ממתין למכסת הספק (429)");
          if (attempt >= 4) throw err;
          await new Promise((r) => setTimeout(r, Math.min(wait, 60_000)));
          continue;
        }
        if (err.kind === "timeout") {
          if (++timeouts < 2) continue;
          throw err;
        }
        if (err.kind === "server" || err.kind === "network") {
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, err.opts.retryAfterMs ?? backoffMs(attempt)));
            continue;
          }
          if (this.canDefer && (this.job!.deferrals ?? 0) < 4) throw new JobDeferred(backoffMs(this.job!.deferrals + 1, 30_000, 10 * 60_000), "שגיאה זמנית אצל הספק, ינסה שוב");
          throw err;
        }
        throw err;
      }
    }
  }

  /* ───────────── checkpoints ───────────── */

  /**
   * Loads what earlier attempts of THIS run already finished (same input), and what they cost. `previous` is a failed
   * run of the same item with the same input: its finished stages are reused too (not paid again).
   */
  loadCheckpoint(inputHash: string, previous?: unknown) {
    const own = this.run.checkpoint as unknown as Checkpoint | null;
    const prev = previous as Checkpoint | null | undefined;
    if (own?.v === 1 && own.inputHash === inputHash) {
      this.checkpoint = own;
      const l = own.ledger;
      if (l && !this.calls.length) {
        this.calls = [...l.calls];
        this.totals = { ...l.totals };
        this.reasoningTokens = l.reasoningTokens;
        this.researchCostUsd = l.researchCostUsd;
        this.usageReported = l.usageReported;
        this.model = l.model;
      }
    } else {
      this.checkpoint = { v: 1, inputHash, stages: prev?.v === 1 && prev.inputHash === inputHash ? { ...prev.stages } : {} };
    }
  }

  has(key: string, hash: string) {
    return this.checkpoint?.stages[key]?.hash === hash;
  }

  /** Runs a stage once: a finished stage with the same input is returned from the checkpoint. */
  async stage<T>(key: string, hash: string, fn: () => Promise<T>): Promise<T> {
    const done = this.checkpoint?.stages[key];
    if (done?.hash === hash) {
      log.info("ai stage reused from checkpoint", { runId: this.run.id, stage: key });
      return done.value as T;
    }
    const value = await fn();
    if (this.checkpoint) {
      this.checkpoint.stages[key] = { hash, value: value as unknown, at: new Date().toISOString() };
      await this.persistLedger();
    }
    return value;
  }

  private async persistLedger() {
    if (!this.checkpoint) return;
    this.checkpoint.ledger = { calls: this.calls, totals: this.totals, reasoningTokens: this.reasoningTokens, researchCostUsd: this.researchCostUsd, usageReported: this.usageReported, model: this.model };
    const r = await db.inventoryAnalysis.updateMany({ where: { id: this.run.id, ...(this.run.lockToken ? { lockToken: this.run.lockToken } : {}) }, data: { checkpoint: asJson(this.checkpoint), updatedAt: new Date() } });
    if (r.count !== 1) {
      this.lost = true;
      throw new LeaseLost();
    }
  }
}
