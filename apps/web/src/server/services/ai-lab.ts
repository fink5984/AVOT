import "server-only";
import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { z } from "zod";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { asJson } from "../json";
import { log } from "../log";
import type { UserPrincipal } from "../auth/principal";
import { assertFailureBudget, rateLimit, recordFailure } from "../rate-limit";
import { getAiSettings } from "../ai/settings";
import { ensureBaseline } from "../ai/baseline";
import { prepareImages } from "../ai/images";
import { buildAnalysisText, buildInstructions } from "../ai/prompt-builder";
import { ANALYSIS_JSON_SCHEMA } from "../ai/schema";
import { LAB_PAGE_EDGE, readWithCloserLook } from "../ai/lab-run";
import { finishCheapRoute, prepareCheapRoute, type CheapImage, type CheapMaterials, type CheapPart, type CheapQuestion, type CheapSettings } from "../ai/lab-cheap";
import { LAB_SEARCH_PRICE_USD, researchAnswer, type LabResearch } from "../ai/lab-research";
import { storage } from "../storage";
import { ensureParagraphs, stripImageIds, stripMeasurements } from "../ai/mapper";
import { cleanAiText } from "../ai/text";
import { computeCost } from "../ai/pricing";
import { LAB_ADDENDUM } from "../ai/lab-prompt";
import { OpenAiProvider } from "../ai/providers/openai";
import { GeminiProvider } from "../ai/providers/gemini";
import { ClaudeProvider } from "../ai/providers/claude";
import type { ProviderRequest, ProviderResponse } from "../ai/providers/types";
import { contextFromBaseline } from "./ai-analysis";

/*
 * "ניסוי מנועים": the same photos, the same item data and the same instructions go to three engines at once, and their
 * headline and description are shown side by side. NOTHING on the book changes: each answer is only kept as a run of
 * kind "ai_lab" (no other screen reads that kind), with its cost. Opening it needs an admin AND the lab password.
 * After reading, each engine checks its own text with its own web search (lab-research.ts). The research and
 * composition steps of the regular analysis are not run.
 */

export const LAB_KIND = "ai_lab";
export const ENGINES = ["gemini", "openai", "claude"] as const;
export type Engine = (typeof ENGINES)[number];

/*
 * A mid-priced model of each company, chosen 2026-12-31 after a trial on real books. The strongest Gemini (gemini-4-carbon)
 * and gpt-6.1-sol did not answer within the 300 seconds that a plain fetch waits, so do not set them here as they are.
 */
const model = (e: Engine) =>
  ({
    gemini: process.env.AI_LAB_GEMINI_MODEL || "gemini-4-helium",
    openai: process.env.AI_LAB_OPENAI_MODEL || "gpt-6.2-sol",
    claude: process.env.AI_LAB_CLAUDE_MODEL || "claude-opus-5-6",
  })[e];

const keyName: Record<Engine, string> = { gemini: "GEMINI_API_KEY", openai: "OPENAI_API_KEY", claude: "ANTHROPIC_API_KEY" };
const MAX_OUTPUT = 48_000;
const TIMEOUT_MS = 12 * 60 * 1000;
const PASSWORD_WINDOW_MS = 15 * 60 * 1000;

/** the economical route's rows (provider column) */
const CHEAP = "cheap";

export const labSchema = z.object({
  action: z.enum(["state", "run", "cheap", "finish"]),
  /** "finish": what a person read, by the question's place in the list; unreadable = looked and could not read */
  answers: z.array(z.object({ index: z.number().int().min(0).max(9), text: z.string().trim().max(300), unreadable: z.boolean().optional() })).max(10).optional(),
  /** "finish": what the person says is the most interesting thing about the copy */
  focus: z.string().trim().max(300).optional(),
  password: z.string().max(100),
  /** null / omitted = the regular instructions only */
  addendum: z.string().max(8000).nullish(),
});

const digest = (s: string) => createHash("sha256").update(s).digest();

export function assertLabPassword(userId: string, password: string) {
  const key = `ai-lab-password:${userId}`;
  assertFailureBudget(key, 5, PASSWORD_WINDOW_MS);
  if (!timingSafeEqual(digest(password), digest(process.env.AI_LAB_PASSWORD || "5984"))) {
    recordFailure(key, PASSWORD_WINDOW_MS);
    throw new AppError("FORBIDDEN", "סיסמה שגויה");
  }
}

/** experiments running in this process (the server is a single instance): itemId -> what is still waited for */
const running = new Map<string, { labId: string; pending: Set<Engine>; startedAt: number }>();

async function ownItem(user: UserPrincipal, itemId: string) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, include: { categoryNotes: true } });
  if (!item) throw notFound("הפריט לא נמצא");
  return item;
}

export async function getLabState(user: UserPrincipal, itemId: string) {
  const item = await ownItem(user, itemId);
  const all = await db.inventoryAnalysis.findMany({ where: { organizationId: user.organizationId, inventoryItemId: itemId, kind: LAB_KIND }, orderBy: { createdAt: "desc" }, take: 40 });
  const rows = all.filter((r) => r.provider !== CHEAP);
  const active = running.get(itemId);
  const labId = active?.labId ?? (rows[0]?.input as { labId?: string } | null)?.labId ?? null;
  const last = rows.filter((r) => (r.input as { labId?: string } | null)?.labId === labId);
  return {
    current: { headline: item.catalogHeadline, description: item.catalogDescription },
    defaultAddendum: LAB_ADDENDUM,
    addendum: (last[0]?.input as { addendum?: string | null } | undefined)?.addendum,
    cheap: cheapState(all.find((r) => r.provider === CHEAP), runningCheap.get(itemId)),
    running: !!active,
    startedAt: active ? new Date(active.startedAt).toISOString() : null,
    engines: ENGINES.map((engine) => {
      const r = last.find((x) => x.provider === engine);
      const out = (r?.result ?? null) as { headline: string | null; description: string | null; boldPhrases: string[]; research?: LabResearch } | null;
      return {
        engine,
        model: r?.model ?? model(engine),
        hasKey: !!process.env[keyName[engine]],
        keyName: keyName[engine],
        pending: !!active?.pending.has(engine),
        headline: out?.headline ?? null,
        description: out?.description ?? null,
        boldPhrases: out?.boldPhrases ?? [],
        research: out?.research ?? null,
        error: r?.error ?? null,
        seconds: r?.durationMs ? Math.round(r.durationMs / 1000) : null,
        costUsd: r?.costUsd == null ? null : Number(r.costUsd),
        images: r?.imageCount ?? null,
      };
    }),
  };
}
export type LabState = Awaited<ReturnType<typeof getLabState>>;

function generate(engine: Engine, req: ProviderRequest, urls: { openai: string; gemini: string }): Promise<ProviderResponse> {
  const key = process.env[keyName[engine]]!;
  if (engine === "claude") return new ClaudeProvider(model(engine), key).generate(req);
  if (engine === "gemini") return new GeminiProvider(model(engine), key, urls.gemini, "high").generate(req);
  return new OpenAiProvider(model(engine), key, urls.openai, "high", "original").generate(req);
}

export async function runLab(user: UserPrincipal, itemId: string, addendum: string | null) {
  await ownItem(user, itemId);
  if (running.has(itemId)) return;
  if (!ENGINES.some((e) => process.env[keyName[e]])) throw new AppError("CONFLICT", "לא הוגדר אף מפתח בשרת");
  rateLimit(`ai-lab-run:${user.organizationId}`, 30, 60 * 60 * 1000);

  const labId = randomUUID();
  const job = { labId, pending: new Set<Engine>(ENGINES.filter((e) => process.env[keyName[e]])), startedAt: Date.now() };
  running.set(itemId, job);
  try {
    const item = await ownItem(user, itemId);
    const settings = await getAiSettings(user.organizationId);
    const baseline = await ensureBaseline(item.id);
    const context = contextFromBaseline(baseline, item);
    const manuscript = ["MANUSCRIPT", "LETTER", "DOCUMENT"].includes(baseline.fields.itemType ?? "");
    const prepared = await prepareImages(user.organizationId, item.id, { ...settings.cfg, BOOK_AI_IMAGE_MAX_EDGE: LAB_PAGE_EDGE }, { manuscript });
    if (!prepared.images.length) throw new AppError("CONFLICT", "אין לספר תמונות לניתוח");
    const skipped = prepared.report.filter((r) => r.status === "skipped").map((r) => ({ label: `${r.category} ${r.sequence}`, reason: r.reason ?? "" }));
    const base = buildInstructions(settings.lib, settings.parts);
    const req: ProviderRequest = {
      instructions: addendum ? `${base}\n\n${addendum}` : base,
      cacheKey: `avot-lab-${settings.instructionHash}`,
      userText: buildAnalysisText(context, prepared.images, { skipped }),
      images: prepared.images.map((i) => ({ id: i.id, label: i.label, data: i.data, mime: i.mime, detail: "high" as const, width: i.width, height: i.height })),
      schemaName: "item_analysis",
      schema: ANALYSIS_JSON_SCHEMA as unknown as Record<string, unknown>,
      maxOutputTokens: MAX_OUTPUT,
      timeoutMs: TIMEOUT_MS,
      inlineBytes: 18 * 1024 * 1024,
    };
    const urls = { openai: settings.cfg.BOOK_AI_OPENAI_BASE_URL, gemini: settings.cfg.BOOK_AI_GEMINI_BASE_URL };
    const imageCount = prepared.images.filter((i) => !i.zoomOf).length;
    // for the closer look: the file and the view rotation behind each sent picture
    const rotations = new Map((await db.photoAsset.findMany({ where: { inventoryItemId: item.id }, select: { id: true, rotation: true } })).map((a) => [a.id, a.rotation]));
    const sources = prepared.images.map((i) => ({ id: i.id, sourceKey: i.sourceKey, rotation: rotations.get(i.assetId) ?? 0, zoomBox: i.zoomBox }));
    const store = storage();

    const one = async (engine: Engine) => {
      const started = Date.now();
      const row = {
        organizationId: user.organizationId,
        inventoryItemId: item.id,
        kind: LAB_KIND,
        provider: engine,
        requestKey: randomUUID(),
        imageCount,
        requestCount: 3,
        input: asJson({ labId, addendum }),
        startedAt: new Date(started),
      };
      try {
        const res = await readWithCloserLook((r) => generate(engine, r, urls), req, sources, (k) => store.getBuffer(k));
        const searcher = { engine, model: model(engine), apiKey: process.env[keyName[engine]]!, baseUrl: engine === "claude" ? "" : urls[engine] };
        const { answer, research } = await researchAnswer(searcher, res, buildAnalysisText(context, [], { skipped: [] }));
        const read = computeCost(res.model, res.usage, { usageReported: !!res.usage });
        const looked = computeCost(res.model, research.usage, { usageReported: !!research.usage });
        const costUsd = read.costUsd === null ? null : read.costUsd + (looked.costUsd ?? 0) + research.searches * LAB_SEARCH_PRICE_USD[engine];
        const tidy = (d: string | null) => cleanAiText(ensureParagraphs(stripMeasurements(stripImageIds(d))), 20_000);
        const description = tidy(answer.catalog.description);
        research.before.description = tidy(research.before.description);
        const tokens = (k: "inputTokens" | "cachedInputTokens" | "outputTokens" | "reasoningTokens") => (res.usage ? res.usage[k] + (research.usage?.[k] ?? 0) : undefined);
        await db.inventoryAnalysis.create({
          data: {
            ...row,
            status: "COMPLETED",
            model: res.model,
            result: asJson({ headline: cleanAiText(stripImageIds(answer.catalog.headline), 300), description, boldPhrases: answer.catalog.boldPhrases ?? [], research }),
            inputTokens: tokens("inputTokens"),
            cachedInputTokens: tokens("cachedInputTokens"),
            outputTokens: tokens("outputTokens"),
            reasoningTokens: tokens("reasoningTokens"),
            costUsd,
            costEstimated: read.estimated || looked.estimated,
            durationMs: Date.now() - started,
            finishedAt: new Date(),
          },
        });
      } catch (err) {
        log.warn("ai lab engine failed", { itemId, engine, err });
        const message = err instanceof Error ? err.message : "שגיאה";
        await db.inventoryAnalysis.create({ data: { ...row, status: "FAILED", model: model(engine), error: message.slice(0, 1000), durationMs: Date.now() - started, finishedAt: new Date() } });
      } finally {
        job.pending.delete(engine);
      }
    };
    // not awaited: the request returns at once and the window asks for the answers as they arrive
    void Promise.allSettled([...job.pending].map(one)).finally(() => running.delete(itemId));
  } catch (err) {
    running.delete(itemId);
    throw err;
  }
}

/* ---------------- the economical route ---------------- */

interface CheapResult {
  headline: string;
  description: string;
  boldPhrases: string[];
  materials: CheapMaterials;
  questions: CheapQuestion[];
  angles: string[];
  parts: CheapPart[];
}

const runningCheap = new Map<string, number>();

function cheapState(row: { result: unknown; error: string | null; costUsd: unknown; durationMs: number | null } | undefined, startedAt: number | undefined) {
  const out = (row?.result ?? null) as CheapResult | null;
  return {
    running: startedAt !== undefined,
    missingKeys: ["GEMINI_API_KEY", "ANTHROPIC_API_KEY"].filter((k) => !process.env[k]),
    headline: out?.headline ?? null,
    description: out?.description ?? null,
    boldPhrases: out?.boldPhrases ?? [],
    // the questions wait until the text was written from the answers
    waiting: !!out && !out.description,
    questions: out && !out.description ? out.questions : [],
    angles: out && !out.description ? (out.angles ?? []) : [],
    confirmed: out?.materials.confirmed ?? [],
    parts: out?.parts ?? [],
    costUsd: row?.costUsd == null ? null : Number(row.costUsd),
    seconds: row?.durationMs ? Math.round(row.durationMs / 1000) : null,
    error: row?.error ?? null,
  };
}

async function cheapSettings(organizationId: string): Promise<CheapSettings> {
  const settings = await getAiSettings(organizationId);
  return {
    geminiKey: process.env.GEMINI_API_KEY!,
    anthropicKey: process.env.ANTHROPIC_API_KEY!,
    geminiUrl: settings.cfg.BOOK_AI_GEMINI_BASE_URL,
    readerModel: model("gemini"),
    expertModel: model("claude"),
    writerModel: settings.cfg.BOOK_AI_GEMINI_MODEL,
    writerInstructions: buildInstructions(settings.lib, settings.parts),
  };
}

const tidyText = <T extends { headline: string; description: string }>(t: T): T => ({
  ...t,
  headline: cleanAiText(stripImageIds(t.headline), 300) ?? "",
  description: cleanAiText(ensureParagraphs(stripMeasurements(stripImageIds(t.description))), 20_000) ?? "",
});

/** starts the work and returns at once; the outcome (or the error) becomes one "ai_lab" row */
function startCheap(user: UserPrincipal, itemId: string, imageCount: number, job: () => Promise<CheapResult>) {
  const started = Date.now();
  runningCheap.set(itemId, started);
  const row = { organizationId: user.organizationId, inventoryItemId: itemId, kind: LAB_KIND, provider: CHEAP, model: CHEAP, requestKey: randomUUID(), imageCount, requestCount: 4, input: asJson({}), startedAt: new Date(started) };
  void (async () => {
    try {
      const result = await job();
      const costUsd = result.parts.reduce((n, p) => n + p.usd, 0);
      await db.inventoryAnalysis.create({ data: { ...row, status: "COMPLETED", result: asJson(result), costUsd, costEstimated: false, durationMs: Date.now() - started, finishedAt: new Date() } });
    } catch (err) {
      log.warn("ai lab cheap route failed", { itemId, err });
      const message = err instanceof Error ? err.message : "שגיאה";
      await db.inventoryAnalysis.create({ data: { ...row, status: "FAILED", error: message.slice(0, 1000), durationMs: Date.now() - started, finishedAt: new Date() } });
    } finally {
      runningCheap.delete(itemId);
    }
  })().catch((err) => log.warn("ai lab cheap route could not be saved", { itemId, err }));
}

function assertCheapKeys() {
  const missing = ["GEMINI_API_KEY", "ANTHROPIC_API_KEY"].filter((k) => !process.env[k]);
  if (missing.length) throw new AppError("CONFLICT", `חסר מפתח בשרת: ${missing.join(", ")}`);
}

export async function runCheap(user: UserPrincipal, itemId: string) {
  const item = await ownItem(user, itemId);
  if (runningCheap.has(itemId)) return;
  assertCheapKeys();
  rateLimit(`ai-lab-run:${user.organizationId}`, 30, 60 * 60 * 1000);

  const settings = await getAiSettings(user.organizationId);
  const baseline = await ensureBaseline(item.id);
  const context = contextFromBaseline(baseline, item);
  const manuscript = ["MANUSCRIPT", "LETTER", "DOCUMENT"].includes(baseline.fields.itemType ?? "");
  const prepared = await prepareImages(user.organizationId, item.id, { ...settings.cfg, BOOK_AI_IMAGE_MAX_EDGE: 2048 }, { manuscript });
  if (!prepared.images.length) throw new AppError("CONFLICT", "אין לספר תמונות לניתוח");
  const rotations = new Map((await db.photoAsset.findMany({ where: { inventoryItemId: item.id }, select: { id: true, rotation: true } })).map((a) => [a.id, a.rotation]));
  const images: CheapImage[] = prepared.images.map((i) => ({ id: i.id, label: i.label, data: i.data, mime: i.mime, width: i.width, height: i.height, sourceKey: i.sourceKey, rotation: rotations.get(i.assetId) ?? 0, zoomBox: i.zoomBox }));
  const store = storage();
  const cheap = await cheapSettings(user.organizationId);
  startCheap(
    user,
    item.id,
    prepared.images.filter((i) => !i.zoomOf).length,
    async () => {
      const found = await prepareCheapRoute(cheap, buildAnalysisText(context, [], { skipped: [] }), buildAnalysisText(context, prepared.images, { skipped: [] }), images, (k) => store.getBuffer(k));
      if (found.questions.length || found.angles.length) return { ...found, headline: "", description: "", boldPhrases: [] };
      // nothing to ask: written right away
      const out = await finishCheapRoute(cheap, found.materials, { confirmed: [], unread: [] }, []);
      return { ...tidyText(out), questions: [], angles: [], parts: [...found.parts, ...out.parts] };
    },
  );
}

/** the second half: the person's answers are researched and the text is written; the book itself is not touched */
export async function finishCheap(user: UserPrincipal, itemId: string, answers: { index: number; text: string; unreadable?: boolean }[], focus: string | undefined) {
  await ownItem(user, itemId);
  if (runningCheap.has(itemId)) return;
  assertCheapKeys();
  const last = await db.inventoryAnalysis.findFirst({ where: { organizationId: user.organizationId, inventoryItemId: itemId, kind: LAB_KIND, provider: CHEAP, status: "COMPLETED" }, orderBy: { createdAt: "desc" } });
  const before = (last?.result ?? null) as CheapResult | null;
  if (!last || !before) throw new AppError("CONFLICT", "צריך קודם להריץ את הניתוח");
  const asked = answers.flatMap((a) => (before.questions[a.index] ? [{ ...a, point: before.questions[a.index]!.point }] : []));
  const confirmed = asked.filter((a) => a.text && !a.unreadable).map((a) => ({ point: a.point, text: a.text }));
  const unread = asked.filter((a) => a.unreadable).map((a) => a.point);
  rateLimit(`ai-lab-run:${user.organizationId}`, 30, 60 * 60 * 1000);
  const cheap = await cheapSettings(user.organizationId);
  const cuts = before.questions.flatMap((q, i) => (q.image ? [{ crop: i + 1, image: Buffer.from(q.image, "base64") }] : []));
  startCheap(user, itemId, last.imageCount ?? 0, async () => {
    const out = await finishCheapRoute(cheap, before.materials, { confirmed, unread, focus: focus || undefined }, cuts);
    return { ...tidyText(out), questions: before.questions, angles: before.angles, parts: [...before.parts, ...out.parts] };
  });
}
