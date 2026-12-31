import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import sharp from "sharp";
import { ProviderError, type ProviderImage, type ProviderRequest, type ProviderResponse } from "./types";

/*
 * Claude (Messages API, official SDK) - used only by the three-engine experiment, not by the regular analysis.
 *  - streaming, so a long answer never times out on the way;
 *  - structured output with the same JSON Schema as the other engines. A schema Claude cannot compile is retried once
 *    without the format, with the schema written into the instructions;
 *  - a policy decline is re-run by the API on a fallback model; the answering model is reported with the result;
 *  - photos are scaled to Claude's limits (2576 px; 2000 px when a request carries more than 20 images; 32 MB a request);
 *  - no tools are offered, so the model can only answer; `search` is the one exception (Claude's web search).
 */

const REQUEST_IMAGE_BYTES = 22 * 1024 * 1024;

/** ["string","null"] with an enum is refused: it becomes anyOf [the enum, null]. */
export function toClaudeSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toClaudeSchema);
  if (!s || typeof s !== "object") return s;
  const src = s as Record<string, unknown>;
  if (Array.isArray(src.type) && Array.isArray(src.enum)) {
    const { type, enum: values, description, ...rest } = src;
    const base = (type as string[]).find((t) => t !== "null");
    return {
      ...(description ? { description } : {}),
      anyOf: [{ ...rest, type: base, enum: (values as unknown[]).filter((v) => v !== null) }, { type: "null" }],
    };
  }
  return Object.fromEntries(Object.entries(src).map(([k, v]) => [k, toClaudeSchema(v)]));
}

async function scaled(images: ProviderImage[]) {
  let edge = images.length > 20 ? 2000 : 2576;
  for (;;) {
    const out = await Promise.all(
      images.map(async (img) => ({
        label: img.label,
        data: await sharp(img.data).resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer(),
      })),
    );
    if (out.reduce((n, i) => n + i.data.length, 0) <= REQUEST_IMAGE_BYTES || edge <= 900) return out;
    edge = Math.round(edge * 0.8);
  }
}

export class ClaudeProvider {
  readonly name = "claude" as const;
  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly effort: "low" | "medium" | "high" | "xhigh" | "max" = "high",
  ) {}

  async generate(req: ProviderRequest): Promise<ProviderResponse> {
    const client = new Anthropic({ apiKey: this.apiKey, timeout: req.timeoutMs, maxRetries: 1 });
    const content: Anthropic.Beta.BetaContentBlockParam[] = [{ type: "text", text: req.userText }];
    for (const img of await scaled(req.images)) {
      content.push({ type: "text", text: `[${img.label}]` });
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: img.data.toString("base64") } });
    }
    const send = (structured: boolean) =>
      client.beta.messages
        .stream({
          model: this.model,
          max_tokens: req.maxOutputTokens,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: structured ? req.instructions : `${req.instructions}\n\n# סכמת התשובה\nהחזר JSON בלבד, בלי טקסט לפניו או אחריו, לפי הסכמה:\n${JSON.stringify(req.schema)}`,
          messages: [{ role: "user", content }],
          output_config: {
            effort: this.effort,
            ...(structured ? { format: { type: "json_schema" as const, schema: toClaudeSchema(req.schema) as Record<string, unknown> } } : {}),
          },
        })
        .finalMessage();

    let message: Anthropic.Beta.BetaMessage;
    try {
      try {
        message = await send(true);
      } catch (err) {
        if (!(err instanceof Anthropic.BadRequestError && /schema|output_config|grammar|compil/i.test(err.message))) throw err;
        message = await send(false);
      }
    } catch (err) {
      throw claudeError(err);
    }

    const u = message.usage;
    const usage = {
      inputTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      cachedInputTokens: u.cache_read_input_tokens ?? 0,
      outputTokens: u.output_tokens,
      reasoningTokens: 0,
      extraReasoningTokens: 0,
    };
    const finish = message.stop_reason ?? "unknown";
    if (finish === "refusal") throw new ProviderError("refused", "Claude: המודל סירב לענות", { usage });
    if ((finish as string) === "schema_enforcement_failed") throw new ProviderError("server", "Claude: התשובה לא יצאה במבנה הנדרש, כדאי להריץ שוב", { usage });
    if (finish === "max_tokens") throw new ProviderError("truncated", "Claude: התשובה נקטעה (max_tokens)", { usage });
    const text = message.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
    if (!text.trim()) throw new ProviderError("server", "Claude: תשובה ריקה", { usage });
    return { text, usage, model: message.model, requestId: message.id, finish };
  }

  /** A research call with Claude's own web search. The answer is the text after the last search; the links are the tool's. */
  async search(req: { instructions: string; userText: string; maxSearches: number; maxOutputTokens: number; timeoutMs: number }) {
    const client = new Anthropic({ apiKey: this.apiKey, timeout: req.timeoutMs, maxRetries: 1 });
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: req.userText }];
    const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, extraReasoningTokens: 0 };
    const citations: { url: string; title: string | null }[] = [];
    let searches = 0;
    try {
      // the API may pause a long search turn: the paused answer is sent back to go on
      for (let turn = 0; turn < 4; turn++) {
        const message = await client.beta.messages
          .stream({
            model: this.model,
            max_tokens: req.maxOutputTokens,
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
            system: req.instructions,
            messages,
            tools: [{ type: "web_search_20260318", name: "web_search", max_uses: req.maxSearches }],
            output_config: { effort: "medium" },
          })
          .finalMessage();
        const u = message.usage;
        usage.inputTokens += u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        usage.cachedInputTokens += u.cache_read_input_tokens ?? 0;
        usage.outputTokens += u.output_tokens;
        searches += u.server_tool_use?.web_search_requests ?? 0;
        for (const b of message.content) if (b.type === "web_search_tool_result" && Array.isArray(b.content)) citations.push(...b.content.map((r) => ({ url: r.url, title: r.title })));
        if (message.stop_reason === "pause_turn") {
          messages.push({ role: "assistant", content: message.content });
          continue;
        }
        if (message.stop_reason !== "end_turn") throw new ProviderError("server", `Claude: החקר נעצר (${message.stop_reason})`, { usage });
        let from = 0;
        message.content.forEach((b, i) => {
          if (b.type !== "text" && b.type !== "thinking") from = i + 1;
        });
        const text = message.content
          .slice(from)
          .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
          .map((b) => b.text)
          .join("");
        return { text, citations, searches, usage };
      }
      throw new ProviderError("timeout", "Claude: החקר לא הסתיים", { usage });
    } catch (err) {
      throw err instanceof ProviderError ? err : claudeError(err);
    }
  }
}

function claudeError(err: unknown): ProviderError {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new ProviderError("auth", `Claude: מפתח ה-API נדחה (${err.status})`);
  if (err instanceof Anthropic.RateLimitError) return new ProviderError("rate_limit", "Claude: חריגה ממגבלת הבקשות");
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError("timeout", "Claude: תם הזמן");
  if (err instanceof Anthropic.APIConnectionError) return new ProviderError("network", `אין חיבור ל-Claude (${err.message})`);
  if (err instanceof Anthropic.APIError) return new ProviderError((err.status ?? 500) >= 500 ? "server" : "bad_request", `Claude: ${err.message.slice(0, 400)}`, { status: err.status });
  return new ProviderError("server", `Claude: ${err instanceof Error ? err.message : "שגיאה"}`);
}
