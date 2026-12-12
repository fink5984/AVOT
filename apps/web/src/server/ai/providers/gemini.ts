import "server-only";
import { createHash } from "node:crypto";
import { fetchWithTimeout, httpError, ProviderError, type AiProvider, type ProviderRequest, type ProviderResponse } from "./types";

/*
 * Gemini API generateContent (POST /v1beta/models/{model}:generateContent) over HTTPS, key in the x-goog-api-key header:
 *  - structured output: responseMimeType application/json + responseJsonSchema (the same JSON Schema as OpenAI).
 *    If the endpoint rejects responseJsonSchema, the request is retried once with the older OpenAPI-style
 *    responseSchema converted from the same schema (see toOpenApiSchema);
 *  - images inline (inlineData, base64), each preceded by its id label. A request larger than req.inlineBytes sends
 *    the images through the Files API (resumable upload; the files expire after 48 hours) and references them;
 *  - caching: Gemini applies implicit caching automatically to repeated prefixes (systemInstruction first);
 *    hits are reported as usageMetadata.cachedContentTokenCount. Explicit cachedContents are not used (they add a
 *    storage charge per hour and are only worth it at high volume);
 *  - thinking tokens (thoughtsTokenCount) are billed in addition to candidatesTokenCount;
 *  - no tools are offered, so the model can only answer.
 */

interface GenerateBody {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  modelVersion?: string;
  responseId?: string;
}

/** uploaded file URIs by content hash, so a retry of the same item does not upload the photos again */
const uploaded = new Map<string, { uri: string; at: number }>();
const UPLOAD_TTL_MS = 40 * 3600_000;

const base64Bytes = (n: number) => Math.ceil(n / 3) * 4;

/** JSON Schema → Gemini OpenAPI schema subset: ["x","null"] → nullable, no additionalProperties, ordered properties. */
export function toOpenApiSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toOpenApiSchema);
  if (!s || typeof s !== "object") return s;
  const src = s as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "additionalProperties") continue;
    if (k === "type" && Array.isArray(v)) {
      const types = v.filter((t) => t !== "null");
      out.type = types[0];
      if (v.includes("null")) out.nullable = true;
    } else if (k === "enum" && Array.isArray(v)) {
      out.enum = v.filter((x) => x !== null);
    } else if (k === "properties" && v && typeof v === "object") {
      out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toOpenApiSchema(pv)]));
      out.propertyOrdering = Object.keys(v);
    } else out[k] = toOpenApiSchema(v);
  }
  return out;
}

export class GeminiProvider implements AiProvider {
  readonly name = "gemini" as const;
  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly thinkingLevel?: string,
  ) {}

  /** the upload endpoint is derived from the configured base URL; the key is only ever sent to that host */
  private async upload(data: Buffer, mime: string, timeoutMs: number): Promise<string> {
    const key = `${createHash("sha256").update(data).digest("hex")}:${createHash("sha256").update(this.apiKey).digest("hex").slice(0, 8)}`;
    const hit = uploaded.get(key);
    if (hit && Date.now() - hit.at < UPLOAD_TTL_MS) return hit.uri;
    const base = new URL(this.baseUrl);
    const start = await fetchWithTimeout(
      `${base.origin}/upload${base.pathname.replace(/\/$/, "")}/files`,
      {
        method: "POST",
        headers: { "x-goog-api-key": this.apiKey, "x-goog-upload-protocol": "resumable", "x-goog-upload-command": "start", "x-goog-upload-header-content-length": String(data.length), "x-goog-upload-header-content-type": mime, "content-type": "application/json" },
        body: JSON.stringify({ file: { display_name: "item-photo" } }),
      },
      timeoutMs,
    );
    if (!start.ok) throw httpError("Gemini Files", start, await start.text(), null);
    const target = start.headers.get("x-goog-upload-url");
    if (!target || new URL(target).origin !== base.origin) throw new ProviderError("server", "Gemini Files: כתובת העלאה לא תקינה");
    const res = await fetchWithTimeout(target, { method: "POST", headers: { "x-goog-api-key": this.apiKey, "x-goog-upload-offset": "0", "x-goog-upload-command": "upload, finalize" }, body: new Uint8Array(data) }, timeoutMs);
    const raw = await res.text();
    if (!res.ok) throw httpError("Gemini Files", res, raw, null);
    const uri = (JSON.parse(raw) as { file?: { uri?: string } }).file?.uri;
    if (!uri) throw new ProviderError("server", "Gemini Files: לא התקבל מזהה קובץ");
    uploaded.set(key, { uri, at: Date.now() });
    return uri;
  }

  private async imageParts(req: ProviderRequest): Promise<Record<string, unknown>[]> {
    const inline = req.images.reduce((s, i) => s + base64Bytes(i.data.length), 0) + req.instructions.length * 2 + req.userText.length * 2;
    const useFiles = req.inlineBytes !== undefined && inline > req.inlineBytes;
    const refs: string[] = [];
    if (useFiles) {
      for (let i = 0; i < req.images.length; i += 4) {
        refs.push(...(await Promise.all(req.images.slice(i, i + 4).map((img) => this.upload(img.data, img.mime, req.timeoutMs)))));
      }
    }
    return req.images.flatMap((img, i) => [{ text: `[${img.label}]` }, useFiles ? { fileData: { mimeType: img.mime, fileUri: refs[i] } } : { inlineData: { mimeType: img.mime, data: img.data.toString("base64") } }]);
  }

  async countTokens(req: ProviderRequest): Promise<number> {
    const url = `${this.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(this.model)}:countTokens`;
    const parts = [{ text: req.userText }, ...(await this.imageParts(req))];
    const res = await fetchWithTimeout(url, { method: "POST", headers: { "x-goog-api-key": this.apiKey, "content-type": "application/json" }, body: JSON.stringify({ generateContentRequest: { model: `models/${this.model}`, systemInstruction: { parts: [{ text: req.instructions }] }, contents: [{ role: "user", parts }] } }) }, req.timeoutMs);
    const raw = await res.text();
    if (!res.ok) throw httpError("Gemini", res, raw, null);
    const n = (JSON.parse(raw) as { totalTokens?: number }).totalTokens;
    if (typeof n !== "number") throw new ProviderError("server", "Gemini: ספירת טוקנים לא התקבלה");
    return n;
  }

  private body(req: ProviderRequest, images: Record<string, unknown>[], legacySchema: boolean) {
    const parts: Record<string, unknown>[] = [{ text: req.userText }, ...images];
    const generationConfig: Record<string, unknown> = {
      responseMimeType: "application/json",
      maxOutputTokens: req.maxOutputTokens,
      ...(legacySchema ? { responseSchema: toOpenApiSchema(req.schema) } : { responseJsonSchema: req.schema }),
    };
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (this.thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel: this.thinkingLevel };
    return { systemInstruction: { parts: [{ text: req.instructions }] }, contents: [{ role: "user", parts }], generationConfig };
  }

  async generate(req: ProviderRequest): Promise<ProviderResponse> {
    const url = `${this.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(this.model)}:generateContent`;
    const images = await this.imageParts(req);
    const send = (legacy: boolean) =>
      fetchWithTimeout(url, { method: "POST", headers: { "x-goog-api-key": this.apiKey, "content-type": "application/json" }, body: JSON.stringify(this.body(req, images, legacy)) }, req.timeoutMs);
    let res = await send(false);
    let raw = await res.text();
    if (res.status === 400 && /responseJsonSchema|response_json_schema/i.test(raw)) {
      res = await send(true);
      raw = await res.text();
    }
    if (!res.ok) throw httpError("Gemini", res, raw, null);
    let j: GenerateBody;
    try {
      j = JSON.parse(raw) as GenerateBody;
    } catch {
      throw new ProviderError("server", "Gemini: תשובה שאינה JSON");
    }
    const requestId = j.responseId ?? null;
    if (j.promptFeedback?.blockReason) throw new ProviderError("refused", `Gemini: הבקשה נחסמה (${j.promptFeedback.blockReason})`, { requestId });
    const cand = j.candidates?.[0];
    const finish = cand?.finishReason ?? "UNKNOWN";
    const u = j.usageMetadata;
    const usage = u
      ? {
          inputTokens: u.promptTokenCount ?? 0,
          cachedInputTokens: u.cachedContentTokenCount ?? 0,
          outputTokens: u.candidatesTokenCount ?? 0,
          reasoningTokens: u.thoughtsTokenCount ?? 0,
          extraReasoningTokens: u.thoughtsTokenCount ?? 0,
        }
      : null;
    if (finish === "MAX_TOKENS") throw new ProviderError("truncated", "Gemini: התשובה נקטעה (MAX_TOKENS)", { requestId, usage });
    if (finish !== "STOP" && finish !== "UNKNOWN") throw new ProviderError("refused", `Gemini: התשובה הופסקה (${finish})`, { requestId, usage });
    const text = (cand?.content?.parts ?? [])
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
    if (!text.trim()) throw new ProviderError("server", "Gemini: תשובה ריקה", { requestId });
    return {
      text,
      usage,
      model: j.modelVersion ?? this.model,
      requestId,
      finish,
    };
  }
}
