/*
 * The AI 2.0 settings kept with the "הגדרות AI" versions (column AiSettings.pipeline): limits, concurrency, image and
 * token budgets, market research, gallery and design policy. Every value is optional; the defaults below apply.
 * Pure: shared by the server, the settings screen's validation and unit tests.
 */
import { z } from "zod";
import { DEFAULT_CONCURRENCY } from "../jobs/lanes";

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const nullableInt = (min: number, max: number) => int(min, max).nullable();

export const DESIGN_FAMILIES = ["split", "twotone", "dark", "parchment", "minimal"] as const;
export type DesignFamily = (typeof DESIGN_FAMILIES)[number];

/** which books get a designed cover */
export const DESIGN_POLICIES = ["all", "special", "premium", "manual"] as const;
export type DesignPolicy = (typeof DESIGN_POLICIES)[number];

/** models offered for the price check (used when the provider is Gemini); the first is the default */
export const PRICE_CHECK_MODELS = ["gemini-3-flash-preview", "gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash"] as const;

export const pipelineSettingsSchema = z
  .object({
    /** false = the earlier single-analysis flow (no composition, categories, valuation, gallery, design) */
    enabled: z.boolean(),
    concurrency: z.object({ analysis: int(0, 16), interactive: int(0, 16), image: int(0, 8), render: int(0, 4), maintenance: int(0, 4) }).partial(),
    limits: z
      .object({
        /** provider quota per provider + model + key */
        maxConcurrentRequests: int(1, 64),
        requestsPerMinute: int(1, 10_000),
        tokensPerMinute: int(1_000, 100_000_000),
        /** concurrent requests kept free for focused fixes */
        interactiveReserve: int(0, 16),
        /** share of every limit that backfill work may use */
        backfillShare: z.number().min(0.05).max(1),
        /** USD per UTC day for the organization; null = no cap */
        dailyCostUsd: z.number().min(0.01).max(100_000).nullable(),
        maxRunCostUsd: z.number().min(0.01).max(1_000).nullable(),
        maxRunCalls: int(3, 200),
      })
      .partial(),
    /** null = what the model supports (ai/capabilities.ts) */
    budgets: z.object({ maxImagesPerRequest: nullableInt(1, 3000), maxRequestMb: nullableInt(1, 512), maxInputTokens: nullableInt(8_000, 2_000_000), maxOutputTokens: nullableInt(1_000, 128_000) }).partial(),
    market: z.object({ enabled: z.boolean(), maxSearches: int(1, 12), maxSources: int(1, 20), currency: z.enum(["USD", "ILS", "EUR", "GBP"]) }).partial(),
    gallery: z.object({ targetMin: int(1, 40), targetMax: int(1, 60), policy: z.string().max(2000) }).partial(),
    design: z
      .object({
        enabled: z.boolean(),
        policy: z.enum(DESIGN_POLICIES),
        /** override per auction house id */
        houses: z.record(z.string().uuid(), z.enum(DESIGN_POLICIES)),
        families: z.array(z.enum(DESIGN_FAMILIES)).min(1),
        languages: z.enum(["he", "he_en"]),
        profile: z.enum(["bidspirit", "wide", "square"]),
        autoFinalize: z.boolean(),
      })
      .partial(),
    pricing: z.object({ model: z.string().trim().min(1).max(80) }).partial(),
    recovery: z.object({ autoRetry: z.boolean(), reuseCheckpointsHours: int(0, 168) }).partial(),
  })
  .partial();
export type PipelineSettingsInput = z.infer<typeof pipelineSettingsSchema>;

export const PIPELINE_DEFAULTS = {
  enabled: true,
  concurrency: DEFAULT_CONCURRENCY,
  limits: { maxConcurrentRequests: 8, requestsPerMinute: 120, tokensPerMinute: 4_000_000, interactiveReserve: 2, backfillShare: 0.25, dailyCostUsd: null as number | null, maxRunCostUsd: 3 as number | null, maxRunCalls: 30 },
  budgets: { maxImagesPerRequest: null as number | null, maxRequestMb: null as number | null, maxInputTokens: null as number | null, maxOutputTokens: null as number | null },
  market: { enabled: true, maxSearches: 5, maxSources: 10, currency: "USD" as "USD" | "ILS" | "EUR" | "GBP" },
  gallery: { targetMin: 7, targetMax: 12, policy: "" },
  design: { enabled: true, policy: "all" as DesignPolicy, houses: {} as Record<string, DesignPolicy>, families: [...DESIGN_FAMILIES] as DesignFamily[], languages: "he_en" as "he" | "he_en", profile: "bidspirit" as "bidspirit" | "wide" | "square", autoFinalize: true },
  recovery: { autoRetry: true, reuseCheckpointsHours: 48 },
  pricing: { model: PRICE_CHECK_MODELS[0] as string },
};
export type PipelineSettings = typeof PIPELINE_DEFAULTS;

/** Stored values (possibly partial, possibly from an older version) over the defaults. Invalid parts are ignored. */
export function resolvePipelineSettings(stored: unknown, env: Record<string, string | undefined> = process.env): PipelineSettings {
  const parsed = pipelineSettingsSchema.safeParse(stored ?? {});
  const s: PipelineSettingsInput = parsed.success ? parsed.data : {};
  const out: PipelineSettings = {
    enabled: s.enabled ?? env.BOOK_AI_PIPELINE !== "1",
    concurrency: { ...PIPELINE_DEFAULTS.concurrency, ...s.concurrency },
    limits: { ...PIPELINE_DEFAULTS.limits, ...s.limits },
    budgets: { ...PIPELINE_DEFAULTS.budgets, ...s.budgets },
    market: { ...PIPELINE_DEFAULTS.market, ...s.market },
    gallery: { ...PIPELINE_DEFAULTS.gallery, ...s.gallery },
    design: { ...PIPELINE_DEFAULTS.design, ...s.design },
    recovery: { ...PIPELINE_DEFAULTS.recovery, ...s.recovery },
    pricing: { ...PIPELINE_DEFAULTS.pricing, ...s.pricing },
  };
  if (out.gallery.targetMax < out.gallery.targetMin) out.gallery.targetMax = out.gallery.targetMin;
  return out;
}
