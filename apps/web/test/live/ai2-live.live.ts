/*
 * LIVE check of the AI 2.0 request shapes and flow against the real provider (costs real money - well under a dollar).
 * No database: the production prompts, schemas, provider adapter, guards, crop cutting and cover renderer on a folder of
 * book photos. Run explicitly:
 *   $env:BOOK_AI_LIVE="1"; $env:AI2_LIVE_IMAGES="<folder with the photos>"; npx vitest run -c vitest.live.config.ts ai2-live
 *   $env:AI2_LIVE_SEARCH="1"  also runs the real market search      $env:AI2_LIVE_FILES="1"  forces the Gemini Files API
 *   $env:AI2_LIVE_REPLAY="1"  no provider call: the saved answers of the last run are processed again (free)
 * Results go to .data/ai-live/ai2-<provider>/ (git-ignored).
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { activeProvider, aiConfig } from "@/server/ai/config";
import { createProvider } from "@/server/ai/providers";
import type { ProviderRequest, ProviderResponse } from "@/server/ai/providers/types";
import { buildAnalysisText, buildInstructions, buildObservationText, cacheKeyFor, type ItemContext } from "@/server/ai/prompt-builder";
import { loadStyleLibrary } from "@/server/ai/style-examples";
import { ANALYSIS_JSON_SCHEMA, analysisResultZ, OBSERVATION_JSON_SCHEMA, observationResultZ, parseAnswer } from "@/server/ai/schema";
import { batchImages, prepareShot, type PreparedImage } from "@/server/ai/images";
import { budgetsFor, capabilitiesFor } from "@/server/ai/capabilities";
import { cleanComposition, COMPOSITION_RULES, compositionSchema, compositionUserText, compositionZ, designMagnifiers, guardCategories, guardGallery, visualFacts, type CompositionContext, type SentImage } from "@/server/ai/composition";
import { coerceMarketAnswer, MARKET_JSON_HINT, MARKET_JSON_SCHEMA, MARKET_RULES, comparablesBlock, guardEstimate, marketAnswerZ, vetComparables, type Comparable } from "@/server/ai/valuation";
import { lenientJson } from "@/server/ai/research";
import { resolveCitations } from "@/server/ai/research-links";
import { webSearch } from "@/server/ai/research-providers";
import { FINALIZE_RULES, FINALIZE_SCHEMA, finalizeAnswerZ } from "@/server/services/finalizer";
import { computeCost } from "@/server/ai/pricing";
import { SEARCH_PRICE_USD } from "@/server/ai/research-core";
import { DEFAULT_CATEGORIES } from "@/server/services/categories";
import { PIPELINE_DEFAULTS } from "@/server/ai/pipeline-settings";
import { cutCrop } from "@/server/services/crops";
import { ellipsePad, roomyBox } from "@/server/services/designs";
import { verifyCopy } from "@/server/design/content";
import { makePlan, type PlanPicture } from "@/server/design/plan";
import { brandMarks, closeRenderer, renderCover } from "@/server/design/render";
import type { EmbeddedPicture } from "@/server/design/html";
import type { DesignCopy } from "@/server/design/types";

const DIR = process.env.AI2_LIVE_IMAGES ?? "";

describe.skipIf(!process.env.BOOK_AI_LIVE || !DIR)("AI 2.0 live check", () => {
  it("analysis -> (search) -> composition -> finalize check -> cover, with real tokens, times and cost", async () => {
    const cfg = aiConfig();
    const provider = createProvider(cfg);
    const out = path.resolve(process.cwd(), ".data/ai-live", `ai2-${provider.name}`);
    fs.mkdirSync(out, { recursive: true });
    const budgets = budgetsFor(capabilitiesFor(provider.name, provider.model));
    const log: Record<string, unknown> = { provider: provider.name, model: provider.model };
    const calls: { stage: string; ms: number; input: number; output: number; reasoning: number; costUsd: number | null }[] = [];
    const replay = !!process.env.AI2_LIVE_REPLAY;
    const run = async (stage: string, req: ProviderRequest): Promise<ProviderResponse> => {
      if (replay) return { text: fs.readFileSync(path.join(out, `${stage}.raw.json`), "utf8"), usage: null, model: provider.model, requestId: null, finish: "replay" };
      const started = Date.now();
      const res = await provider.generate(req);
      const u = res.usage!;
      const cost = computeCost(res.model, u, { usageReported: true }).costUsd;
      calls.push({ stage, ms: Date.now() - started, input: u.inputTokens, output: u.outputTokens + u.extraReasoningTokens, reasoning: u.reasoningTokens, costUsd: cost });
      fs.writeFileSync(path.join(out, `${stage}.raw.json`), res.text);
      return res;
    };

    /* the photos, prepared exactly as production does */
    const files = fs.readdirSync(DIR).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();
    expect(files.length).toBeGreaterThan(1);
    const images: ProviderRequest["images"] = [];
    const sent: SentImage[] = [];
    const originals = new Map<string, Buffer>();
    for (const [i, file] of files.entries()) {
      const buffer = fs.readFileSync(path.join(DIR, file));
      const isTitle = /title|shaar/i.test(file);
      const shot = await prepareShot(buffer, { rotation: 0, detail: isTitle, zoom: isTitle && i < 3 }, cfg);
      const id = `img-${String(i + 1).padStart(2, "0")}`;
      originals.set(id, buffer);
      images.push({ id, label: `${id} · ${isTitle ? "שער" : "תמונה"}`, data: shot.full.data, mime: "image/jpeg", detail: isTitle ? "high" : "auto", width: shot.full.width, height: shot.full.height });
      sent.push({ id, assetId: id, zoomOf: null, zoomBox: null });
      for (const z of shot.zooms) {
        const zid = `${id}-${z.suffix}`;
        images.push({ id: zid, label: `${zid} · הגדלה של ${id} (${z.name})`, data: z.data, mime: "image/jpeg", detail: "high", width: z.width, height: z.height });
        sent.push({ id: zid, assetId: id, zoomOf: id, zoomBox: z.box });
      }
    }
    log.images = { photos: files.length, sent: images.length, bytes: images.reduce((s, i) => s + i.data.length, 0) };

    const lib = loadStyleLibrary();
    const instructions = buildInstructions(lib);
    const context: ItemContext = { itemType: null, title: "ספר ישן", subtitle: null, author: null, printPlace: null, printYear: null, publisher: null, edition: null, extent: null, bibliographicNotes: null, conditionNotes: null, dimensionsMm: null, photographerNotes: null, categoryNotes: [] };
    const common = { instructions, cacheKey: cacheKeyFor(lib, "live"), maxOutputTokens: budgets.maxOutputTokens, timeoutMs: 300_000, inlineBytes: process.env.AI2_LIVE_FILES ? 1000 : budgets.inlineBytes };

    const first = await run("analysis", { ...common, userText: buildAnalysisText(context, images as never, { skipped: [] }), images, schemaName: "item_analysis", schema: ANALYSIS_JSON_SCHEMA as unknown as Record<string, unknown> });
    const result = parseAnswer(first.text, analysisResultZ);
    const facts = visualFacts(result, sent);
    log.understanding = { findings: facts.findings, regions: facts.crops.map((c) => ({ key: c.key, imageId: c.imageId, kind: c.kind, box: c.box })), droppedRegions: facts.dropped, images: facts.images.map((i) => ({ id: i.id, role: i.role, quality: i.quality, duplicateOf: i.duplicateOf })) };

    /* real market search (optional) */
    let comparables: Comparable[] = [];
    if (process.env.AI2_LIVE_SEARCH && !replay) {
      const p = activeProvider(cfg);
      const started = Date.now();
      const f = result.fields;
      const res = await webSearch({
        provider: p.provider,
        model: p.model,
        apiKey: p.apiKey,
        baseUrl: p.provider === "gemini" ? cfg.BOOK_AI_GEMINI_BASE_URL : cfg.BOOK_AI_OPENAI_BASE_URL,
        instructions: MARKET_RULES,
        userText: `# הפריט\n${JSON.stringify({ title: f.title.value, author: f.author.value, printPlace: f.printPlace.value, printYear: f.printYear.value }, null, 2)}\nלכל היותר 4 חיפושים ו-8 פריטי השוואה.`,
        schema: MARKET_JSON_SCHEMA as unknown as Record<string, unknown>,
        schemaName: "market_comparables",
        jsonHint: MARKET_JSON_HINT,
        maxSearches: 4,
        maxOutputTokens: 8000,
        timeoutMs: 240_000,
        reasoning: "low",
      });
      const u = res.usage;
      calls.push({ stage: "market", ms: Date.now() - started, input: u?.inputTokens ?? 0, output: (u?.outputTokens ?? 0) + (u?.extraReasoningTokens ?? 0), reasoning: u?.reasoningTokens ?? 0, costUsd: (u ? (computeCost(res.model, u, { usageReported: true }).costUsd ?? 0) : 0) + res.searches * SEARCH_PRICE_USD[p.provider] });
      fs.writeFileSync(path.join(out, "market.raw.txt"), res.text);
      try {
        const citations = res.hostOnly ? await resolveCitations(res.citations) : res.citations;
        log.citations = citations.map((c) => c.url.slice(0, 140));
        const vetted = vetComparables(marketAnswerZ.parse(coerceMarketAnswer(JSON.parse(lenientJson(res.text)))), citations, { max: 10, hostOnly: res.hostOnly, at: new Date().toISOString() });
        comparables = vetted.comparables;
        log.market = { searches: res.searches, searched: res.searched, citations: res.citations.length, hostOnly: res.hostOnly, kept: comparables.length, dropped: vetted.dropped, comparables };
      } catch (err) {
        log.market = { error: String(err).slice(0, 500), searches: res.searches };
      }
    }

    const cc: CompositionContext = { categories: DEFAULT_CATEGORIES.CONTENT.map((c) => c[1]), attributes: DEFAULT_CATEGORIES.ATTRIBUTE.map((c) => c[1]), gallery: PIPELINE_DEFAULTS.gallery, families: PIPELINE_DEFAULTS.design.families, currency: "USD", designWanted: true };
    const second = await run("composition", {
      instructions: `${instructions}\n\n${COMPOSITION_RULES}`,
      cacheKey: "live-compose",
      userText: compositionUserText({ context, result, facts, researchBlock: "# מחקר חיצוני\nלא בוצע.", comparablesBlock: comparablesBlock(comparables), c: cc }),
      images: [],
      schemaName: "catalog_composition",
      schema: compositionSchema(cc) as unknown as Record<string, unknown>,
      maxOutputTokens: 24_000,
      timeoutMs: 300_000,
    });
    const composed = cleanComposition(parseAnswer(second.text, compositionZ));
    const gallery = guardGallery(composed.gallery, facts, new Set(facts.crops.filter((c) => composed.crops.some((x) => x.key === c.key && x.forGallery)).map((c) => c.key)));
    const estimate = guardEstimate(composed.valuation, comparables, "USD");
    log.composition = { headline: composed.headline, description: composed.description, highlight: composed.highlight, categories: guardCategories(composed.categories, cc), estimate, gallery, crops: composed.crops, design: composed.design };

    const third = await run("finalize", {
      instructions: FINALIZE_RULES,
      cacheKey: "live-finalize",
      userText: `# התוכן המאושר\nכותרת: ${composed.headline}\nתיאור:\n${composed.description}\n\n# הטקסטים הקודמים של העיצוב\n${JSON.stringify(composed.design.copy)}\n\n# תקריבים בעיצוב\n${composed.design.magnify.map((m) => `${m.key}: ${m.captionHe}`).join("\n")}`,
      images: [],
      schemaName: "catalog_finalize",
      schema: FINALIZE_SCHEMA as unknown as Record<string, unknown>,
      maxOutputTokens: 6000,
      timeoutMs: 180_000,
    });
    parseAnswer(third.text, finalizeAnswerZ);

    /* close-ups cut from the sources, and the cover the engine makes from this real answer */
    const pictures = new Map<string, EmbeddedPicture>();
    const planPictures: PlanPicture[] = [];
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const refOf = new Map<string, string>();
    const embed = async (buf: Buffer, isCrop: boolean): Promise<EmbeddedPicture> => {
      const r = await sharp(buf).flatten({ background: "#ffffff" }).resize({ width: 1500, height: 1500, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
      return { uri: `data:image/jpeg;base64,${r.data.toString("base64")}`, width: r.info.width, height: r.info.height, paper: "#d9ccb0", isCrop };
    };
    let n = 0;
    const shapes = new Map(designMagnifiers(composed.design.magnify, facts).map((m) => [m.key, m.shape]));
    for (const img of facts.images) {
      const ref = `a:${uuid(++n)}`;
      refOf.set(img.id, ref);
      pictures.set(ref, await embed(originals.get(img.id)!, false));
      planPictures.push({ ref, role: img.role, isCrop: false });
    }
    for (const c of facts.crops) {
      const ref = `c:${uuid(++n)}`;
      refOf.set(c.key, ref);
      const cut = await cutCrop(originals.get(c.imageId)!, 0, c.box);
      fs.writeFileSync(path.join(out, `crop-${c.key}-${c.kind}.jpg`), cut.data);
      // the cover shows a close-up the way services/designs.ts cuts it: room around the area, or grown to fit an ellipse
      const grown = shapes.get(c.key) === "rect" ? null : ellipsePad(c.box);
      const shown = shapes.has(c.key) ? await cutCrop(originals.get(c.imageId)!, 0, grown ?? roomyBox(c.box)) : cut;
      pictures.set(ref, { ...(await embed(shown.data, true)), padded: !!grown });
      planPictures.push({ ref, role: c.kind, isCrop: true });
    }
    const captions: DesignCopy["captions"] = {};
    for (const m of composed.design.magnify) {
      const ref = refOf.get(m.key);
      if (ref && m.captionHe) captions[ref.slice(2)] = { he: m.captionHe, en: m.captionEn, quote: m.quote };
    }
    const quotes = Object.fromEntries(Object.entries(composed.design.copy.quotes).filter((e): e is [string, string] => !!e[1]));
    const verified = verifyCopy({ ...composed.design.copy, quotes, captions }, { headline: composed.headline ?? "", description: composed.description ?? "" });
    const magnify = designMagnifiers(composed.design.magnify, facts).map((m) => ({ ref: refOf.get(m.key) ?? "", shape: m.shape })).filter((m) => m.ref.startsWith("c:"));
    const brief = { family: composed.design.needed ? (composed.design.family as "split") : ("plain" as const), main: composed.design.mainImages.map((i) => refOf.get(i)).filter((x): x is string => !!x), magnify };
    const plan = makePlan(planPictures, brief, verified.copy, { seedKey: "live" });
    const cover = await renderCover({ plan, copy: verified.copy, pictures, branding: { houseName: "אבות", marks: await brandMarks(), lotNumber: null } });
    fs.writeFileSync(path.join(out, "cover.png"), cover.png);
    await closeRenderer();
    log.cover = { family: plan.family, arrangement: plan.arrangement, renderMs: cover.ms, warnings: cover.warnings, droppedTexts: verified.issues };
    log.calls = calls;
    log.totalCostUsd = Number(calls.reduce((s, c) => s + (c.costUsd ?? 0), 0).toFixed(4));
    log.totalMs = calls.reduce((s, c) => s + c.ms, 0);
    fs.writeFileSync(path.join(out, replay ? "report-replay.json" : "report.json"), JSON.stringify(log, null, 2));
    process.stdout.write(`LIVE ${provider.name} ${provider.model}: ${calls.map((c) => `${c.stage} ${c.ms}ms ${c.input}/${c.output}tok $${c.costUsd?.toFixed(4)}`).join(" | ")} | total $${log.totalCostUsd}\n`);
    expect(composed.headline).toBeTruthy();
  });
});

/*
 * The same photos in ONE request versus the earlier limits (16 images / 14 MB per request, observations then a final
 * request). One run of each: an indication, not a statistic.  $env:AI2_LIVE_COMPARE="1"
 */
describe.skipIf(!process.env.BOOK_AI_LIVE || !DIR || !process.env.AI2_LIVE_COMPARE)("all photos together vs the earlier split", () => {
  it("measures requests, tokens, time, cost and what was found", async () => {
    const cfg = aiConfig();
    const provider = createProvider(cfg);
    const budgets = budgetsFor(capabilitiesFor(provider.name, provider.model));
    const lib = loadStyleLibrary();
    const instructions = buildInstructions(lib);
    const context: ItemContext = { itemType: null, title: "ספר ישן", subtitle: null, author: null, printPlace: null, printYear: null, publisher: null, edition: null, extent: null, bibliographicNotes: null, conditionNotes: null, dimensionsMm: null, photographerNotes: null, categoryNotes: [] };
    const images: PreparedImage[] = [];
    for (const [i, file] of fs.readdirSync(DIR).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort().entries()) {
      const isTitle = /title|shaar/i.test(file);
      const shot = await prepareShot(fs.readFileSync(path.join(DIR, file)), { rotation: 0, detail: isTitle, zoom: false }, cfg);
      const id = `img-${String(i + 1).padStart(2, "0")}`;
      images.push({ id, assetId: id, category: isTitle ? "TITLE_PAGE" : "INTERIOR", label: id, zoomOf: null, zoomBox: null, source: "original", sourceKey: file, data: shot.full.data, mime: "image/jpeg", width: shot.full.width, height: shot.full.height, detail: isTitle ? "high" : "auto" });
    }
    const common = { instructions, cacheKey: cacheKeyFor(lib, "compare"), maxOutputTokens: budgets.maxOutputTokens, timeoutMs: 300_000, inlineBytes: budgets.inlineBytes };
    const summary: Record<string, unknown>[] = [];
    for (const [name, maxImages, maxBytes] of [["all-at-once", budgets.maxImages, budgets.maxRequestBytes], ["earlier-16-images", 16, 14 * 1024 * 1024]] as const) {
      const [finalImages, ...others] = batchImages(images, maxImages, maxBytes);
      const started = Date.now();
      let input = 0;
      let output = 0;
      let cost = 0;
      const call = async (req: ProviderRequest) => {
        const r = await provider.generate(req);
        input += r.usage!.inputTokens;
        output += r.usage!.outputTokens + r.usage!.extraReasoningTokens;
        cost += computeCost(r.model, r.usage, { usageReported: true }).costUsd ?? 0;
        return r.text;
      };
      const observations = await Promise.all(others.map(async (b, i) => parseAnswer(await call({ ...common, userText: buildObservationText(context, b, { index: i + 1, total: others.length }), images: b, schemaName: "item_observations", schema: OBSERVATION_JSON_SCHEMA as unknown as Record<string, unknown> }), observationResultZ)));
      const text = others.length ? buildAnalysisText(context, finalImages!, { skipped: [], earlierImages: others.flat(), observations }) : buildAnalysisText(context, finalImages!, { skipped: [] });
      const result = parseAnswer(await call({ ...common, userText: text, images: finalImages!, schemaName: "item_analysis", schema: ANALYSIS_JSON_SCHEMA as unknown as Record<string, unknown> }), analysisResultZ);
      const row = { name, photos: images.length, requests: 1 + others.length, ms: Date.now() - started, input, output, costUsd: Number(cost.toFixed(4)), findings: result.findings.length, fieldsFound: Object.values(result.fields).filter((f) => f.status === "found").length, imagesDescribed: result.imagesReviewed.length };
      summary.push(row);
      process.stdout.write(`COMPARE ${JSON.stringify(row)}\n`);
    }
    fs.mkdirSync(path.resolve(process.cwd(), ".data/ai-live"), { recursive: true });
    fs.writeFileSync(path.resolve(process.cwd(), `.data/ai-live/compare-${provider.name}.json`), JSON.stringify(summary, null, 2));
  });
});
