import "server-only";
import { z } from "zod";
import { AppError } from "../errors";

/*
 * AI analysis configuration — environment only, no settings screen. Switching provider is one variable:
 *   BOOK_AI_PROVIDER=openai | gemini
 * Keys stay on the server (never NEXT_PUBLIC_*). Model ids are configuration, never hard-coded in the logic;
 * the defaults below are only the suggested starting points (checked against the providers on 2026-11-07).
 */

const int = (def: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? def : Number(v)))
    .pipe(z.number().int().min(min).max(max));

/** unset = decided by the model's capabilities (ai/capabilities.ts); set = an explicit override */
const optInt = (min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? null : Number(v)))
    .pipe(z.number().int().min(min).max(max).nullable());

const schema = z.object({
  BOOK_AI_PROVIDER: z.enum(["openai", "gemini"]).default("openai"),
  OPENAI_API_KEY: z.string().optional(),
  BOOK_AI_OPENAI_MODEL: z.string().trim().min(1).default("gpt-5.4-mini"),
  /**
   * reasoning effort (none | minimal | low | medium | high); empty = the model's own default.
   * "low" measured best for gpt-5.4-mini on Hebrew title pages (2026-11-07): far better readings than none at the
   * same cost; medium cost 2.6x without better results.
   */
  BOOK_AI_OPENAI_REASONING: z.string().trim().default("low"),
  /**
   * OpenAI detail level for title pages and their zooms (ordinary photos go with "auto"). For the gpt-5.4 family
   * "high" is capped at 2,500 patches of 32 px (about 1600 x 1600): on a real title-page spread the model then missed
   * the place, the printer and the author (item 10000270, 2026-11-08). "original" allows 10,000 patches / 6000 px.
   * Use "high" for a model that does not support "original" (gpt-5.2, gpt-4.1-mini).
   */
  BOOK_AI_OPENAI_DETAIL: z.enum(["original", "high", "auto", "low"]).default("original"),
  BOOK_AI_OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  GEMINI_API_KEY: z.string().optional(),
  BOOK_AI_GEMINI_MODEL: z.string().trim().min(1).default("gemini-3-flash-preview"),
  /** Gemini 3 thinking level (minimal | low | medium | high); empty = the model's default */
  BOOK_AI_GEMINI_THINKING: z.string().trim().optional(),
  BOOK_AI_GEMINI_BASE_URL: z.string().url().default("https://generativelanguage.googleapis.com/v1beta"),
  /** images in one provider request (default: the model's limit); more images are analysed in stages */
  BOOK_AI_MAX_IMAGES_PER_REQUEST: optInt(1, 3000),
  /** total image bytes (after preparation) in one request (default: the model's limit) */
  BOOK_AI_MAX_REQUEST_MB: optInt(1, 512),
  /** long edge of an ordinary image sent to the model */
  BOOK_AI_IMAGE_MAX_EDGE: int(1600, 512, 4096),
  /** long edge of title pages and their zoomed halves (small text, signatures) */
  BOOK_AI_DETAIL_MAX_EDGE: int(3200, 768, 6000),
  /** zoomed top / bottom halves of the first title pages: 0 disables */
  BOOK_AI_TITLE_ZOOM_PAGES: int(2, 0, 6),
  /** manuscripts / handwritten letters / documents: how many photos get the detail size and zoomed halves (0 disables) */
  BOOK_AI_MANUSCRIPT_ZOOM_PAGES: int(6, 0, 20),
  BOOK_AI_JPEG_QUALITY: int(82, 50, 95),
  /** default: 64,000 where the model supports it */
  BOOK_AI_MAX_OUTPUT_TOKENS: optInt(1000, 128000),
  BOOK_AI_TIMEOUT_SECONDS: int(240, 20, 900),
  /** whole-request token budget (instructions + examples + item + images, estimated before sending); default: from the model */
  BOOK_AI_MAX_INPUT_TOKENS: optInt(8000, 2000000),
  /**
   * Price overrides, USD per 1M tokens, JSON: {"gpt-5.4-mini":{"input":0.75,"cachedInput":0.075,"output":4.5}}.
   * Merged over the built-in table in pricing.ts.
   */
  BOOK_AI_PRICING: z.string().optional(),
  /**
   * Run the analysis inside the requesting process instead of the job queue (the job is created RUNNING, so no
   * worker ever claims it). Only for a local server that shares the database with an older production version
   * whose worker does not know AI_ANALYZE, while that local server runs with JOB_WORKER_ENABLED=false.
   */
  BOOK_AI_INLINE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});

export type AiConfig = z.infer<typeof schema>;
export type ProviderName = AiConfig["BOOK_AI_PROVIDER"];

/** Read on every call (cheap): a changed variable takes effect after the process restarts, without code changes. */
export function aiConfig(source: Record<string, string | undefined> = process.env): AiConfig {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new AppError("INTERNAL", `הגדרות ה-AI אינן תקינות (${lines})`);
  }
  return parsed.data;
}

export interface ActiveProvider {
  provider: ProviderName;
  model: string;
  apiKey: string;
}

/** The one active provider. Throws a clear Hebrew error when its key is missing. */
export function activeProvider(cfg: AiConfig = aiConfig()): ActiveProvider {
  if (cfg.BOOK_AI_PROVIDER === "gemini") {
    if (!cfg.GEMINI_API_KEY) throw new AppError("CONFLICT", "ניתוח AI אינו מוגדר: חסר GEMINI_API_KEY בשרת");
    return { provider: "gemini", model: cfg.BOOK_AI_GEMINI_MODEL, apiKey: cfg.GEMINI_API_KEY };
  }
  if (!cfg.OPENAI_API_KEY) throw new AppError("CONFLICT", "ניתוח AI אינו מוגדר: חסר OPENAI_API_KEY בשרת");
  return { provider: "openai", model: cfg.BOOK_AI_OPENAI_MODEL, apiKey: cfg.OPENAI_API_KEY };
}

/** For the UI: is analysis possible at all (without revealing anything about the key). */
export function aiAvailable(): boolean {
  try {
    activeProvider();
    return true;
  } catch {
    return false;
  }
}
