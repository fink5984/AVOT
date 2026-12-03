import "server-only";
import type { z } from "zod";
import type { Job } from "@prisma/client";
import { activeProvider } from "./config";
import { acquireSlot, coolDown, limitKeyOf, releaseSlot, type CallCategory } from "./limiter";
import { computeCost } from "./pricing";
import { providerForRun } from "./providers";
import { ProviderError, type ProviderRequest } from "./providers/types";
import { parseAnswer } from "./schema";
import { estimateRequestTokens } from "./run-context";
import type { ResolvedAiSettings } from "./settings";

/*
 * One small structured call outside an analysis run (the Catalog Finalizer's check, the backfill script): the same
 * provider, the same shared quota and ledger, no retries beyond what the job queue does.
 */
export async function focusedCall<T>(
  a: { organizationId: string; itemId: string; settings: ResolvedAiSettings; purpose: string; category: CallCategory; job?: Job | null; request: Omit<ProviderRequest, "timeoutMs" | "cacheKey"> & { timeoutMs?: number; cacheKey?: string }; validator: z.ZodType<T, z.ZodTypeDef, unknown> },
): Promise<{ value: T; costUsd: number | null }> {
  const provider = providerForRun(a.settings.cfg);
  const req: ProviderRequest = { timeoutMs: Math.min(180_000, a.settings.cfg.BOOK_AI_TIMEOUT_SECONDS * 1000), cacheKey: `avot-${a.purpose}`, ...a.request };
  let apiKey = "none";
  try {
    apiKey = activeProvider(a.settings.cfg).apiKey;
  } catch {
    /* a test provider */
  }
  const limitKey = limitKeyOf(provider.name, provider.model, apiKey);
  const slot = await acquireSlot(
    { organizationId: a.organizationId, limitKey, provider: provider.name, model: provider.model, purpose: a.purpose, category: a.category, estimatedTokens: estimateRequestTokens(provider.name, req), timeoutMs: req.timeoutMs, limits: a.settings.pipeline.limits, jobId: a.job?.id ?? null, inventoryItemId: a.itemId },
    // a job may be put back in the queue; the local script waits in place
    { canDefer: !!a.job && a.job.deferrals < 10, maxWaitMs: a.job ? undefined : 10 * 60_000 },
  );
  let cost: number | null = null;
  try {
    const res = await provider.generate(req);
    const u = res.usage;
    cost = u ? computeCost(res.model, u, { usageReported: true }).costUsd : null;
    await releaseSlot(slot, { ok: true, inputTokens: u?.inputTokens, outputTokens: u ? u.outputTokens + u.extraReasoningTokens : null, costUsd: cost, model: res.model });
    return { value: parseAnswer(res.text, a.validator), costUsd: cost };
  } catch (err) {
    if (err instanceof ProviderError && err.kind === "rate_limit") await coolDown(limitKey, err.opts.retryAfterMs ?? 30_000, "הספק ביקש להאט (429)");
    // a successful provider call whose answer did not validate is already closed: only an unfinished one is closed here
    if (cost === null) await releaseSlot(slot, { ok: false, errorKind: err instanceof ProviderError ? err.kind : "invalid_answer" }).catch(() => undefined);
    throw err;
  }
}
