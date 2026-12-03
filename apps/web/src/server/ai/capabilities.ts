/*
 * What a model can take in one request. The analysis sends EVERY photo of an item in one request whenever these
 * limits allow it, and splits only when they do not. Values read from the providers' documentation on 2026-12-03:
 *
 *  Gemini 3 Flash: input 1,048,576 tokens, output 65,536 tokens; an image at the default resolution is 1,120 tokens;
 *    the documentation gives both 20 MB (image guide) and 100 MB (files guide) for an inline request, so larger
 *    requests than 18 MB are sent through the Files API (ai/providers/gemini.ts) and no limit is relied upon.
 *  OpenAI gpt-5.4: context 1,050,000; gpt-5.4-mini / nano: 400,000; output 128,000; up to 1,500 images and 512 MB per
 *    request; an image is counted in 32px patches (high: at most 2,500, original: at most 10,000) x 1.2.
 *
 * A model that is not listed gets conservative limits. An admin (settings) or the environment can lower or raise them.
 * Pure: unit tested.
 */

export type ProviderName = "openai" | "gemini";

export interface ModelCapabilities {
  /** images in one request */
  maxImages: number;
  /** bytes of one request when the images travel inside it */
  maxRequestBytes: number;
  /** larger requests may reference uploaded files instead (Gemini Files API) */
  filesApi: boolean;
  /** above this the Files API is used */
  inlineBytes: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  /** false = an unknown model: conservative values */
  known: boolean;
}

const MB = 1024 * 1024;

const GEMINI_3: ModelCapabilities = { maxImages: 900, maxRequestBytes: 400 * MB, filesApi: true, inlineBytes: 18 * MB, maxInputTokens: 1_048_576, maxOutputTokens: 65_536, known: true };
const openai = (context: number): ModelCapabilities => ({ maxImages: 1500, maxRequestBytes: 480 * MB, filesApi: false, inlineBytes: 480 * MB, maxInputTokens: context, maxOutputTokens: 128_000, known: true });
const UNKNOWN: ModelCapabilities = { maxImages: 16, maxRequestBytes: 14 * MB, filesApi: false, inlineBytes: 14 * MB, maxInputTokens: 200_000, maxOutputTokens: 16_000, known: false };

export function capabilitiesFor(provider: ProviderName, model: string): ModelCapabilities {
  if (provider === "gemini") return /^gemini-(3|4)[.-]/.test(model) ? GEMINI_3 : UNKNOWN;
  if (/^gpt-5\.4-(mini|nano)(-\d{4}-\d{2}-\d{2})?$/.test(model)) return openai(400_000);
  if (/^gpt-5\.4(-\d{4}-\d{2}-\d{2})?$/.test(model)) return openai(1_050_000);
  if (/^gpt-5-(mini|nano)(-\d{4}-\d{2}-\d{2})?$/.test(model)) return openai(400_000);
  return UNKNOWN;
}

export interface Budgets {
  maxImages: number;
  maxRequestBytes: number;
  inlineBytes: number;
  filesApi: boolean;
  maxOutputTokens: number;
  /** ceiling used to raise the output budget after a truncated answer */
  outputCeiling: number;
  maxInputTokens: number;
}

/** the output budget an analysis starts with when the model supports it (thinking tokens included) */
export const TARGET_OUTPUT_TOKENS = 64_000;
/** the input budget is never above this, even for a model with a larger context: cost and latency */
export const INPUT_CEILING = 800_000;

export interface BudgetOverrides {
  maxImagesPerRequest?: number | null;
  maxRequestMb?: number | null;
  maxInputTokens?: number | null;
  maxOutputTokens?: number | null;
}

/** The limits of one request: the model's capabilities, narrowed by the settings / environment overrides. */
export function budgetsFor(caps: ModelCapabilities, env: BudgetOverrides = {}, settings: BudgetOverrides = {}): Budgets {
  const pick = (k: keyof BudgetOverrides) => env[k] ?? settings[k] ?? null;
  const output = Math.min(pick("maxOutputTokens") ?? TARGET_OUTPUT_TOKENS, caps.maxOutputTokens);
  const mb = pick("maxRequestMb");
  const maxRequestBytes = mb === null ? caps.maxRequestBytes : mb * MB;
  return {
    maxImages: Math.min(pick("maxImagesPerRequest") ?? caps.maxImages, 3000),
    maxRequestBytes,
    inlineBytes: Math.min(caps.inlineBytes, maxRequestBytes),
    filesApi: caps.filesApi,
    maxOutputTokens: output,
    outputCeiling: Math.max(output, Math.min(caps.maxOutputTokens, pick("maxOutputTokens") ?? caps.maxOutputTokens)),
    maxInputTokens: pick("maxInputTokens") ?? Math.min(INPUT_CEILING, caps.maxInputTokens - output - 4_000),
  };
}

export interface ImageSize {
  width: number;
  height: number;
  /** "high" = the detail setting of title pages and zooms */
  detail: "high" | "auto";
}

/** Estimated input tokens of one image for a provider (used for budgets and the rate limiter, not for billing). */
export function imageTokens(provider: ProviderName, img: ImageSize, openaiHighDetail: string = "original"): number {
  if (provider === "gemini") return 1120;
  const mode = img.detail === "high" ? openaiHighDetail : "auto";
  const cap = mode === "original" ? 10_000 : 2_500;
  const maxDim = mode === "original" ? 6000 : 2048;
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height, 1));
  const patches = Math.ceil((img.width * scale) / 32) * Math.ceil((img.height * scale) / 32);
  return Math.ceil(Math.min(patches, cap) * 1.2);
}
