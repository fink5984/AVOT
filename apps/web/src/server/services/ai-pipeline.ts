import "server-only";
import { db } from "../db";
import { log } from "../log";
import { AppError } from "../errors";
import { JobDeferred, LeaseLost } from "../jobs/queue";
import { budgetsFor, capabilitiesFor } from "../ai/capabilities";
import { cleanComposition, compositionSchema, compositionUserText, compositionZ, COMPOSITION_RULES, COMPOSITION_VERSION, designMagnifiers, guardCategories, guardGallery, visualFacts, type Composition, type CompositionContext, type SentImage } from "../ai/composition";
import { cleanTags } from "../bidspirit/tags";
import { CostLimitReached } from "../ai/limiter";
import { runMarketResearch, type MarketRecord } from "../ai/market-research";
import { identificationFrom, runResearch, type Meter, type ResearchRun } from "../ai/research";
import { emptyResearch, researchBlock, vetClaims, type ResearchRecord } from "../ai/research-core";
import { hashOf, type RunContext } from "../ai/run-context";
import { ProviderError } from "../ai/providers/types";
import { InvalidAnswerError, isEnglishProse, type AnalysisResult } from "../ai/schema";
import { HEBREW_AGAIN, type ItemContext } from "../ai/prompt-builder";
import { comparablesBlock, guardEstimate } from "../ai/valuation";
import type { ResolvedAiSettings } from "../ai/settings";
import { wantsDesign } from "./designs";
import { mismatchedYears } from "../design/content";
import { ensureCategories } from "./categories";
import type { PipelineOutputs } from "./ai-outputs";

/*
 * The steps after the photos were understood, each checkpointed on the run (a retry never pays for a finished step):
 *   research (bibliographic) -> market (past sales) -> composition (highlight, text, categories, estimate, gallery,
 *   close-ups, cover brief). A step that fails records it and the analysis continues with what it has; waiting for a
 *   quota, a lost claim and a cost cap are not such failures.
 */

const fatal = (err: unknown) => err instanceof JobDeferred || err instanceof LeaseLost || err instanceof CostLimitReached;

/** The web search takes a slot of the same quota and is recorded in the ledger like every call. */
export const searchMeter =
  (ctx: RunContext, purpose: string): Meter =>
  (fn, timeoutMs) =>
    ctx.metered(purpose, 8000, timeoutMs, fn, 1);

export async function researchStep(ctx: RunContext, settings: ResolvedAiSettings, result: AnalysisResult): Promise<ResearchRecord> {
  const id = identificationFrom(result);
  await ctx.progress("research");
  const run = await ctx.stage<ResearchRun>("research", hashOf([id, settings.research]), () => runResearch({ cfg: settings.cfg, settings: settings.research, identification: id, meter: searchMeter(ctx, "research") }));
  const record = run.record;
  ctx.research = record;
  ctx.researchCostUsd = (ctx.researchCostUsd || 0) + (record.costUsd ?? 0);
  if (record.searches > 0 || record.status === "failed") ctx.calls.push({ stage: "research", images: [], attempt: 1, ok: record.status !== "failed", ms: record.durationMs, error: record.status === "failed" ? (record.reason ?? undefined) : undefined, model: record.model ?? undefined, usage: run.usage ?? undefined });
  return record;
}

export async function marketStep(ctx: RunContext, settings: ResolvedAiSettings, result: AnalysisResult): Promise<MarketRecord> {
  const id = identificationFrom(result);
  const market = settings.pipeline.market;
  if (market.enabled && settings.research.enabled) await ctx.progress("market");
  const out = await ctx.stage("market", hashOf([id, market, settings.research]), () =>
    runMarketResearch({ organizationId: ctx.run.organizationId, itemId: ctx.run.inventoryItemId, cfg: settings.cfg, research: settings.research, market, identification: id, meter: searchMeter(ctx, "market") }),
  );
  const record = out.record;
  ctx.researchCostUsd += record.costUsd ?? 0;
  if (record.searches > 0 || record.status === "failed") ctx.calls.push({ stage: "market", images: [], attempt: 1, ok: record.status !== "failed", ms: record.durationMs, error: record.status === "failed" ? (record.reason ?? undefined) : undefined, model: record.model ?? undefined, usage: out.usage ?? undefined });
  return record;
}

export async function compositionContext(organizationId: string, settings: ResolvedAiSettings): Promise<CompositionContext> {
  await ensureCategories(organizationId);
  const cats = await db.category.findMany({ where: { organizationId, active: true }, orderBy: [{ kind: "asc" }, { sortOrder: "asc" }], select: { name: true, kind: true } });
  const p = settings.pipeline;
  return {
    categories: cats.filter((c) => c.kind === "CONTENT").map((c) => c.name),
    attributes: cats.filter((c) => c.kind === "ATTRIBUTE").map((c) => c.name),
    gallery: p.gallery,
    families: p.design.families,
    currency: p.market.currency,
    designWanted: wantsDesign(p.design, { houseId: null, aiNeeded: true, special: true, estimate: Number.MAX_SAFE_INTEGER }),
  };
}

export interface ComposeArgs {
  ctx: RunContext;
  settings: ResolvedAiSettings;
  context: ItemContext;
  instructions: string;
  cacheKey: string;
  result: AnalysisResult;
  sent: SentImage[];
  categoryOfAsset: Map<string, string>;
}

export interface ComposedPipeline {
  result: AnalysisResult;
  outputs: PipelineOutputs;
}

export async function composeStep(a: ComposeArgs): Promise<ComposedPipeline> {
  const { ctx, settings, context, result } = a;
  const partial: string[] = [];
  const research = await researchStep(ctx, settings, result).catch((err) => {
    if (fatal(err)) throw err;
    log.warn("research step failed", { runId: ctx.run.id, err });
    return emptyResearch("failed", "המחקר החיצוני נכשל", settings.research);
  });
  ctx.research = research;
  const market = await marketStep(ctx, settings, result);
  // switched off in the settings is a choice, not a missing part
  const priced = settings.pipeline.market.enabled && settings.research.enabled;
  if (priced && market.status !== "completed") partial.push(`מחקר מחירים: ${market.reason ?? "לא הושלם"}`);

  const facts = visualFacts(result, a.sent);
  for (const i of facts.images) i.category = a.categoryOfAsset.get(i.assetId) ?? "";
  const cc = await compositionContext(ctx.run.organizationId, settings);
  const budgets = budgetsFor(capabilitiesFor(ctx.provider.name, ctx.provider.model), {}, settings.pipeline.budgets);

  await ctx.progress("compose");
  const userText = compositionUserText({
    context,
    result,
    facts,
    researchBlock: research.sources.length ? researchBlock(research) : "# מחקר חיצוני\nלא נמצאו מקורות חיצוניים: אל תוסיף מידע שאינו מהתמונות ומהנתונים.",
    comparablesBlock: comparablesBlock(market.comparables),
    c: cc,
  });
  const req = {
    instructions: `${a.instructions}\n\n${COMPOSITION_RULES}`,
    cacheKey: `${a.cacheKey}-compose`,
    userText,
    images: [],
    schemaName: "catalog_composition",
    schema: compositionSchema(cc) as unknown as Record<string, unknown>,
    maxOutputTokens: Math.min(24_000, budgets.maxOutputTokens),
    timeoutMs: ctx.cfg.BOOK_AI_TIMEOUT_SECONDS * 1000,
  };

  let composed: Composition | null = null;
  try {
    composed = await ctx.stage("compose", hashOf([COMPOSITION_VERSION, req.instructions, userText, cc]), async () => {
      let c: Composition = await ctx.call("compose", req, compositionZ, { outputCeiling: budgets.outputCeiling });
      if (isEnglishProse(c.description)) c = await ctx.call("compose-hebrew", { ...req, userText: userText + HEBREW_AGAIN }, compositionZ, { outputCeiling: budgets.outputCeiling });
      return c;
    });
  } catch (err) {
    if (fatal(err)) throw err;
    if (!(err instanceof ProviderError || err instanceof InvalidAnswerError || err instanceof AppError)) throw err;
    log.warn("composition failed, keeping the photo-based result", { runId: ctx.run.id, err });
    partial.push(`הרכבת התוכן והגלריה נכשלה (${err.message.slice(0, 160)}). נשמר התיאור שנכתב מהתמונות.`);
    result.warnings.push("שלב ההרכבה לא הושלם: קטגוריות, הערכת שווי, גלריה ועיצוב לא נוצרו.");
  }

  const empty: PipelineOutputs = { schema: 2, composed: false, highlight: null, categories: null, estimate: null, comparables: market.comparables, gallery: null, crops: facts.crops, cropChoices: [], images: facts.images, findings: facts.findings, design: null, partial, droppedRegions: facts.dropped };
  if (!composed) return { result, outputs: empty };
  composed = cleanComposition(composed);
  composed.design = { ...composed.design, magnify: designMagnifiers(composed.design.magnify, facts) };

  if (composed.description && composed.headline) {
    result.catalog = { ...result.catalog, headline: composed.headline, description: composed.description, boldPhrases: composed.boldPhrases };
    research.usedInWriting = research.sources.length > 0;
  }
  if (composed.highlight.main) {
    result.catalogHighlight = {
      status: "found",
      mainFeature: composed.highlight.main,
      reason: composed.highlight.reason,
      evidence: composed.highlight.imageIds.join(", ") || (result.catalogHighlight?.evidence ?? null),
      confidence: result.catalogHighlight?.confidence ?? "medium",
      verified: composed.highlight.verified,
      secondaryFeatures: composed.highlight.secondary,
    };
  }
  research.claims = vetClaims(composed.claims, research.sources);
  for (const c of composed.contradictions) if (c.trim() && !research.contradictions.includes(c.trim())) research.contradictions.push(c.trim().slice(0, 500));
  result.requiresReview.push(...composed.requiresReview.slice(0, 6));
  for (const y of mismatchedYears(`${result.catalog.headline ?? ""}\n${result.catalog.description ?? ""}`)) {
    result.requiresReview.push({ field: "catalogDescription", reason: `השנה העברית ${y.hebrew} והשנה הלועזית ${y.civil} אינן מתאימות זו לזו: יש לבדוק בשער` });
  }
  for (const c of research.contradictions) result.requiresReview.push({ field: "research", reason: `מחקר חיצוני סותר או מסייג את הזיהוי: ${c}` });
  for (const v of research.requiresVerification.slice(0, 4)) result.requiresReview.push({ field: "research", reason: `מחקר חיצוני - נדרש אימות אנושי: ${v}` });
  if (research.status === "failed" || (research.status === "skipped" && settings.research.enabled)) result.warnings.push(`המחקר החיצוני לא בוצע: ${research.reason ?? "סיבה לא ידועה"}`);

  // without the research and without a sale of our own there is nothing an estimate could rest on
  const estimate = priced || market.comparables.length ? guardEstimate({ ...composed.valuation, confidence: composed.valuation.confidence }, market.comparables, cc.currency) : null;
  const cropKeys = new Set(facts.crops.filter((c) => composed!.crops.some((x) => x.key === c.key && x.forGallery)).map((c) => c.key));
  const gallery = guardGallery(composed.gallery, facts, cropKeys);
  for (const m of gallery.missingEvidence) result.requiresReview.push({ field: "images", reason: `חסרה תמונה שמוכיחה: ${m}` });

  return {
    result,
    outputs: { ...empty, composed: true, highlight: composed.highlight, categories: guardCategories(composed.categories, cc), bidspiritTags: cleanTags(composed.bidspiritTags), estimate, gallery, cropChoices: composed.crops, design: composed.design, partial },
  };
}
