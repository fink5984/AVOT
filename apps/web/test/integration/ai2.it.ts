/*
 * AI 2.0 end to end against a real database and local storage, with a fake provider and a fake web search (no network,
 * no paid call): one run produces the text, categories, estimate, gallery, close-ups and cover; approval matches the
 * cover to the APPROVED text (the mandatory scenario of an old signature and year); checkpoints, splitting and the
 * export rules.
 */
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { storage } from "@/server/storage";
import { requestAnalysis, runAnalysis, getAiState } from "@/server/services/ai-analysis";
import { approveReview } from "@/server/services/item-review";
import { listInventory, updateItem } from "@/server/services/inventory";
import { designCopyKey } from "@/server/services/design-thumbs";
import { keys } from "@/server/storage";
import { setProviderOverride } from "@/server/ai/providers";
import { savePipelineSettings } from "@/server/ai/settings";
import { setWebSearchOverride, type WebSearchRequest } from "@/server/ai/research-providers";
import { setLinkProbeOverride } from "@/server/ai/research-links";
import { ProviderError, type AiProvider, type ProviderRequest, type ProviderResponse } from "@/server/ai/providers/types";
import { AI_FIELD_NAMES, type AnalysisResult } from "@/server/ai/schema";
import { finalizeItem } from "@/server/services/finalizer";
import { designCopySchema } from "@/server/design/types";
import { ensureLeads, tryLead, tryKey, widePreviewKey, freshFinal, renderFinal, renderWide, wideCoverOf, designsWithoutWide, findDesign, designView, editDesign } from "@/server/services/designs";
import { closeRenderer } from "@/server/design/render";
import { runDirectionJob } from "@/server/services/art-direction";
import type { DesignPlan } from "@/server/design/plan";
import { latestItemValuation, lotValuation, adoptRecommendedPrice } from "@/server/services/valuations";
import { itemCategories, setItemCategories, listCategories, categoryReport } from "@/server/services/categories";
import { effectiveLotGallery, getItemGallery, saveItemGallery } from "@/server/services/gallery";
import { itemCrops, updateCrop } from "@/server/services/crops";
import { createCatalog } from "@/server/services/catalogs";
import { assignToCatalog } from "@/server/services/assignments";
import { runExportJob, requestExport } from "@/server/services/exports";
import { createPhotographedBook, dropStandInPhoto, hasDb, makeOrg } from "./helpers";

const f = (value: string | null) => ({ status: (value ? "found" : "unknown") as "found" | "unknown", value, confidence: (value ? "high" : null) as "high" | null, source: (value ? "image" : null) as "image" | null, imageIds: value ? ["img-02"] : [], note: null });

/** What the model "saw": a signature (on the title page) and a stamp, with relative boxes. */
function understanding(): AnalysisResult {
  return {
    itemType: { value: "BOOK", confidence: "high", note: null },
    identification: { summary: "אמונת חכמים, זולקווא", existingTitleCheck: "matches", conflicts: [] },
    fields: { ...(Object.fromEntries(AI_FIELD_NAMES.map((k) => [k, f(null)])) as AnalysisResult["fields"]), title: f("אמונת חכמים"), printPlace: f("זולקווא"), printYear: f('תר"ח'), conditionNotes: f("כתמים.") },
    catalog: { headline: "אמונת חכמים - טיוטה", description: "טיוטה.", boldPhrases: [], confidence: "medium" },
    findings: [{ kind: "signature", imageIds: ["img-02"], transcription: "משה סופר", reading: "probable", attribution: "רבי משה סופר", attributionBasis: "כתב יד", significance: "חתימת רב", importance: "main", confidence: "high", region: { imageId: "img-02", x: 0.3, y: 0.7, w: 0.3, h: 0.1 } }],
    catalogHighlight: { status: "found", mainFeature: "חתימת רבי משה סופר", reason: null, evidence: null, confidence: "high", verified: true, secondaryFeatures: [] },
    imagesReviewed: [
      { imageId: "img-01", shows: "כריכה", usable: true, role: "cover", quality: "good", duplicateOf: null },
      { imageId: "img-02", shows: "דף שער", usable: true, role: "title_page", quality: "good", duplicateOf: null },
      { imageId: "img-03", shows: "עמוד פנימי", usable: true, role: "inner_page", quality: "good", duplicateOf: null },
      { imageId: "img-04", shows: "אותו עמוד פנימי", usable: true, role: "inner_page", quality: "acceptable", duplicateOf: "img-03" },
    ],
    cropCandidates: [{ imageId: "img-02", kind: "title_page", x: 0.05, y: 0.05, w: 0.9, h: 0.9, caption: "דף השער", reason: null, confidence: "high" }],
    requiresReview: [],
    warnings: [],
  };
}

const DESCRIPTION = 'ספר אמונת חכמים. זולקווא, תר"ח [1848].\n\nבשער חתימת רבי משה סופר.\n\nכתמים.';
const HEADLINE = "חתימת רבי משה סופר על ספר אמונת חכמים";

function composition(categories: string[]) {
  return {
    highlight: { main: "חתימת רבי משה סופר", reason: "חתימה", verified: true, secondary: [], imageIds: ["img-02"] },
    headline: HEADLINE,
    description: DESCRIPTION,
    conditionNotes: "כתמים.",
    boldPhrases: ["חתימת רבי משה סופר"],
    claims: [],
    contradictions: [],
    requiresReview: [],
    categories: { primary: categories.includes("חסידות") ? "חסידות" : categories[0], secondary: ["מוסר"], attributes: ["חתימה", "לא קיים"], confidence: "high" },
    valuation: { low: 800, high: 1200, mid: 1000, opening: 900, confidence: "high", rationale: "שתי מכירות", warning: null, factorsUp: ["חתימה"], factorsDown: ["כתמים"] },
    gallery: { images: [{ id: "img-02", reason: "שער", evidenceFor: ["f1"] }, { id: "img-04", reason: "כפול", evidenceFor: [] }, { id: "img-03", reason: "פנים", evidenceFor: [] }, { id: "c1", reason: "חתימה", evidenceFor: ["f1"] }], main: "img-02", missingEvidence: [] },
    crops: [{ key: "c1", forGallery: true, forDesign: true, caption: "חתימת רבי משה סופר" }, { key: "c2", forGallery: false, forDesign: false, caption: null }],
    design: {
      needed: true,
      family: "split",
      reason: "חתימה",
      mainImages: ["img-02"],
      magnify: [{ key: "c1", shape: "oval", captionHe: "חתימת רבי משה סופר", captionEn: "signed", quote: "בשער חתימת רבי משה סופר." }],
      copy: { titleHe: "אמונת חכמים", subtitleHe: null, titleEn: "Emunat Chachamim", subtitleEn: null, authorHe: null, placeHe: "זולקווא", placeEn: "Zolkiew", yearHe: 'תר"ח', yearEn: "1848", hookHe: "חתימת רבי משה סופר", hookEn: "signed", badges: ["SIGNATURE"], quotes: { titleHe: "ספר אמונת חכמים", placeHe: "זולקווא", yearHe: 'זולקווא, תר"ח', hookHe: "חתימת רבי משה סופר", authorHe: null, subtitleHe: null } },
    },
  };
}

/** The art director: the title page with the binding behind it, and a second composition of three. */
function direction() {
  const view = (imageId: string) => ({ imageId, show: "whole", x: null, y: null, w: null, h: null, tilt: null });
  return {
    titlePages: [],
    finds: [],
    gallery: ["img-02", "img-01", "img-03"].map((imageId) => ({ imageId, why: "נבחרה" })),
    covers: [
      { pictures: [view("img-02"), view("img-01")], arrangement: "behind", why: "שער וכריכה" },
      { pictures: [view("img-02"), view("img-01"), view("img-03")], arrangement: "pile", why: "שלוש" },
    ],
  };
}

class Fake implements AiProvider {
  readonly name = "openai" as const;
  readonly model = "gpt-5.4-mini";
  requests: ProviderRequest[] = [];
  fail: ((req: ProviderRequest, n: number) => ProviderError | null) | null = null;
  finalizeAnswer: unknown = null;
  leadAnswer: unknown = { leads: [] };
  async generate(req: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(req);
    const err = this.fail?.(req, this.requests.length);
    if (err) throw err;
    let body: unknown;
    if (req.schemaName === "item_analysis") body = understanding();
    else if (req.schemaName === "item_observations") body = { images: req.images.map((i) => ({ imageId: i.id, shows: "עמוד", transcriptions: [], findings: [], condition: null })), summary: "תצפית" };
    else if (req.schemaName === "catalog_composition") body = composition(((req.schema as { properties: { categories: { properties: { primary: { enum: string[] } } } } }).properties.categories.properties.primary.enum.filter(Boolean)));
    else if (req.schemaName === "catalog_finalize") body = this.finalizeAnswer;
    else if (req.schemaName === "cover_director") body = direction();
    else if (req.schemaName === "cover_lead") body = this.leadAnswer;
    else throw new ProviderError("bad_request", `unexpected ${req.schemaName}`);
    return { text: JSON.stringify(body), usage: { inputTokens: 3000, cachedInputTokens: 1000, outputTokens: 800, reasoningTokens: 100, extraReasoningTokens: 0 }, model: "gpt-5.4-mini", requestId: null, finish: "completed" };
  }
}

const comparable = (n: number, over: object = {}) => ({ house: "קדם", saleName: `מכירה ${n}`, lot: String(n), url: `https://www.kedem-auctions.example.com/lot/${n}`, saleDate: "2024-05-01", description: "אמונת חכמים עם חתימה", printYear: 'תר"ח', edition: null, condition: null, features: "חתימה", openingPrice: 500, hammerPrice: 1000 + n, totalPrice: null, currency: "USD", sold: "sold", match: "same_edition", differences: null, priceSource: "עמוד הלוט", ...over });

const search = async (req: WebSearchRequest) => {
  if (req.schemaName === "market_comparables") {
    const list = [comparable(1), comparable(2), comparable(3, { sold: "unsold", hammerPrice: 700 }), comparable(4, { url: "https://invented.example.com/x" })];
    return { text: JSON.stringify({ comparables: list, notes: [] }), citations: list.slice(0, 3).map((c) => ({ url: c.url, title: c.house })), searched: ["אמונת חכמים"], searches: 2, hostOnly: false, usage: null, model: "gpt-5.4-mini", requestId: null };
  }
  return { text: JSON.stringify({ sources: [], summary: "", contradictions: [], requiresVerification: [], inaccessible: [] }), citations: [], searched: [], searches: 1, hostOnly: false, usage: null, model: "gpt-5.4-mini", requestId: null };
};

describe.skipIf(!hasDb)("AI 2.0 pipeline", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  const fake = new Fake();
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    process.env.OPENAI_API_KEY = "sk-it-not-used";
    process.env.BOOK_AI_PROVIDER = "openai";
    delete process.env.BOOK_AI_PIPELINE;
    ctx = await makeOrg("ai2");
    setProviderOverride(fake);
    setWebSearchOverride(search);
    setLinkProbeOverride(async (url) => ({ status: 200, finalUrl: url, contentType: "text/html", body: `<html>${"טקסט ".repeat(200)} מחיר פטיש: $1,001 </html>` }));
  });
  afterEach(() => {
    fake.requests = [];
    fake.fail = null;
    delete process.env.BOOK_AI_MAX_IMAGES_PER_REQUEST;
  });
  afterAll(async () => {
    setProviderOverride(null);
    setWebSearchOverride(null);
    setLinkProbeOverride(null);
    await closeRenderer();
    process.env = savedEnv;
  });

  async function photo(itemId: string, category: "COVER" | "TITLE_PAGE" | "INTERIOR", seq: number) {
    const key = `orgs/${ctx.org.id}/it-ai2/${itemId}/${seq}.jpg`;
    const svg = Buffer.from(`<svg width="1200" height="1600"><rect width="1200" height="1600" fill="#d8c9a8"/><rect x="100" y="100" width="1000" height="1400" fill="#efe5cc" stroke="#333" stroke-width="12"/><text x="600" y="420" font-size="110" text-anchor="middle">${category}</text><text x="540" y="1200" font-size="80">signature ${seq}</text></svg>`);
    const jpg = await sharp(svg).jpeg().toBuffer();
    await storage().putBuffer(key, jpg, "image/jpeg");
    return db.photoAsset.create({
      data: { organizationId: ctx.org.id, inventoryItemId: itemId, category, captureId: randomUUID(), source: "SIMULATOR", sequence: seq, sortOrder: seq, capturedAt: new Date(), files: { create: [{ role: "PRIMARY", originalFilename: "a.jpg", mimeType: "image/jpeg", extension: "jpg", sizeBytes: jpg.length, sha256: "0".repeat(64), storageKey: key, uploadStatus: "VERIFIED" }] } },
    });
  }

  async function newBook() {
    const { item } = await createPhotographedBook(ctx.editor, { title: "אמונת חכמים" });
    await dropStandInPhoto(item.id);
    await photo(item.id, "COVER", 1);
    await photo(item.id, "TITLE_PAGE", 2);
    await photo(item.id, "INTERIOR", 3);
    await photo(item.id, "INTERIOR", 4);
    return item;
  }

  /** the approval and the step that follows it: only now is there a cover */
  async function approve(itemId: string) {
    const v = await db.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
    await approveReview(ctx.admin, itemId, { detailsVersion: v.detailsVersion });
    await finalizeItem(ctx.org.id, itemId, ctx.admin.userId);
  }
  const directorCalls = () => fake.requests.filter((r) => r.schemaName === "cover_director");

  async function analyse(itemId: string) {
    const r = await requestAnalysis(ctx.editor, itemId, { requestKey: randomUUID() });
    await runAnalysis(r.runId).catch(() => undefined);
    return db.inventoryAnalysis.findUniqueOrThrow({ where: { id: r.runId } });
  }

  it("one click: text, categories, estimate, gallery, close-ups and a cover - every photo sent in one request", async () => {
    const item = await newBook();
    const run = await analyse(item.id);
    expect(run.error).toBeNull();
    expect(run.status).toBe("COMPLETED");
    expect(run.pipelineVersion).toBe(2);
    expect(fake.requests.map((r) => r.schemaName)).toEqual(["item_analysis", "catalog_composition", "cover_director"]);
    // the art director saw every photo, with what the analysis found
    expect(fake.requests[2]!.images.map((i) => i.id)).toEqual(fake.requests[0]!.images.map((i) => i.id));
    expect(fake.requests[2]!.userText).toContain("משה סופר");
    // all four photos (and the zooms of the title page) went in the one visual request
    expect(fake.requests[0]!.images.map((i) => i.id)).toEqual(["img-01", "img-02", "img-02-top", "img-02-bottom", "img-03", "img-04"]);
    expect(fake.requests[0]!.maxOutputTokens).toBe(64_000);
    expect((run.progress as { stage: string }).stage).not.toBe("save");

    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.catalogHeadline).toBe(HEADLINE);
    expect(after.catalogDescription).toContain("חתימת רבי משה סופר");

    const cats = await itemCategories(item.id);
    expect(cats.primary?.name).toBe("חסידות");
    expect(cats.attributes.map((a) => a.name)).toEqual(["חתימה"]);

    const v = (await latestItemValuation(ctx.org.id, item.id))!;
    expect(v.status).toBe("OK");
    expect(v.opening).toBe(800); // never above the low estimate
    // the invented link was dropped; the unsold lot keeps no hammer price; a price found on the page is marked
    expect(v.comparables.map((c) => c.lot)).toEqual(["1", "2", "3"]);
    expect(v.comparables.find((c) => c.lot === "3")!.hammerPrice).toBeNull();
    expect(v.comparables.find((c) => c.lot === "1")!.verification).toBe("price_on_page");

    const crops = await itemCrops(ctx.org.id, item.id);
    expect(crops.map((c) => c.kind).sort()).toEqual(["signature", "title_page"]);
    const signature = crops.find((c) => c.kind === "signature")!;
    expect(signature.box).toEqual({ x: 0.3, y: 0.7, w: 0.3, h: 0.1 });
    // the pixels really are the region (30% x 10% of 1200x1600 plus the small margin)
    expect(signature.width).toBeGreaterThanOrEqual(360);
    expect(signature.width).toBeLessThanOrEqual(400);
    expect(signature.lowResolution).toBe(true);

    const gallery = await getItemGallery(ctx.org.id, item.id);
    const chosen = gallery.pictures.filter((p) => p.selected);
    // the duplicate was dropped, the cover added, the signature close-up is evidence
    expect(chosen.filter((p) => p.type === "photo")).toHaveLength(3);
    expect(chosen.some((p) => p.cropId === signature.id)).toBe(true);
    expect(gallery.inForce).toBe(true); // the AI's choice is the catalog gallery at once, without an approval step

    // no cover before a person approved the details, and none can be made by hand
    expect(await findDesign(ctx.org.id, item.id, null)).toBeNull();
    await expect(editDesign(ctx.editor, item.id, null, { action: "create" })).rejects.toThrow(/אחרי אישור/);
    const ledger = await db.aiCall.findMany({ where: { runId: run.id } });
    expect(ledger.map((c) => c.purpose).sort()).toEqual(["compose", "final", "market", "research"]);

    // the approval composes it: the director sees the photos again, with the approved text
    await approve(item.id);
    expect(directorCalls()).toHaveLength(2);
    expect(directorCalls()[1]!.userText).toContain(HEADLINE);
    const design = (await findDesign(ctx.org.id, item.id, null))!;
    expect(design.previewKey).not.toBeNull();
    // its choice is the cover: how many pictures, which, how they lie; the other composition waits
    const plan = design.plan as unknown as DesignPlan;
    expect(plan.images).toHaveLength(2);
    expect(plan.images[0]!.ref).toBe(`a:${gallery.pictures.find((p) => p.category === "TITLE_PAGE")!.assetId}`);
    expect(plan.arrangement).toBe("behind");
    expect(plan.alternatives.map((x) => [x.arrangement, x.images.length])).toEqual([["pile", 3]]);
  }, 120_000);

  it("MANDATORY: the editor corrects the signature and the year only in the description; the final cover shows neither old value", async () => {
    const item = await newBook();
    await analyse(item.id);
    const description = 'ספר אמונת חכמים. זולקווא, תקצ"ב [1832].\n\nבשער חתימת רבי עקיבא איגר.\n\nכתמים.';
    const current = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    await updateItem(ctx.editor, item.id, { catalogDescription: description, catalogHeadline: "חתימת רבי עקיבא איגר על ספר אמונת חכמים" }, { expectedVersion: current.detailsVersion });
    // the bibliographic field still holds the old year: it is not what the cover uses
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).printYear).toBe('תר"ח');
    const v2 = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    await approveReview(ctx.admin, item.id, { detailsVersion: v2.detailsVersion });
    expect(await db.job.count({ where: { type: "CATALOG_FINALIZE", payload: { path: ["itemId"], equals: item.id } } })).toBe(1);

    // the focused check answers with the new texts, but also tries to keep one old value: it is rejected again
    fake.finalizeAnswer = { copy: { titleHe: "אמונת חכמים", subtitleHe: null, titleEn: "Emunat Chachamim", subtitleEn: null, authorHe: null, placeHe: "זולקווא", placeEn: "Zolkiew", yearHe: 'תקצ"ב', yearEn: "1848", hookHe: "חתימת רבי עקיבא איגר", hookEn: "signed", badges: ["SIGNATURE"], quotes: { titleHe: "ספר אמונת חכמים", placeHe: "זולקווא", yearHe: 'זולקווא, תקצ"ב', hookHe: "חתימת רבי עקיבא איגר", authorHe: null, subtitleHe: null } }, captions: [], valuationAffected: true, notes: ["השתנו החתימה והשנה"] };
    fake.requests = [];
    const result = (await finalizeItem(ctx.org.id, item.id, ctx.admin.userId))!;
    expect(result.aiUsed).toBe(true);
    // the texts are written again from what was approved, then the cover is composed
    // then the close-ups the book has are looked at, so the cover magnifies only what the approved text is about
    expect(fake.requests.map((r) => r.schemaName).filter((n) => !n.startsWith("cover_closeup"))).toEqual(["catalog_finalize", "cover_director"]);
    expect(fake.requests.some((r) => r.schemaName === "cover_closeups")).toBe(true);
    expect(fake.requests[0]!.images).toHaveLength(0);
    expect(fake.requests[1]!.userText).toContain("עקיבא איגר");

    const design = (await findDesign(ctx.org.id, item.id, null))!;
    await renderFinal(design.id);
    const rendered = await db.itemDesignRender.findFirstOrThrow({ where: { designId: design.id }, orderBy: { createdAt: "desc" } });
    const shown = JSON.stringify(rendered.copy);
    expect(shown).not.toContain("משה סופר");
    expect(shown).not.toContain("1848");
    expect(shown).not.toContain('תר"ח');
    expect(shown).toContain("עקיבא איגר");
    const done = (await findDesign(ctx.org.id, item.id, null))!;
    expect(done.status).toBe("READY");
    expect(await freshFinal(done)).toBe(true);

    // the wide picture for Bidspirit is made in the same job, from the same data, and counts only while it agrees with the final image
    const wide = (await wideCoverOf(done))!;
    expect(wide).not.toBeNull();
    const wideMeta = await sharp(await storage().getBuffer(wide.key)).metadata();
    expect([wideMeta.width, wideMeta.height]).toEqual([3000, 1110]);
    expect((await designView(ctx.admin, item.id, null)).design!.wideUrl).toContain("variant=bidspirit");
    expect(await storage().exists(keys.designScreen(wide.key))).toBe(true);
    // a cover made before there was one: it is found, made once, and then left alone
    await db.itemDesignRender.deleteMany({ where: { designId: done.id, profile: "bidspirit_large" } });
    expect(await wideCoverOf(done)).toBeNull();
    expect(await designsWithoutWide(ctx.org.id)).toContain(done.id);
    expect(await renderWide(done.id)).toBe("made");
    expect(await renderWide(done.id)).toBe("have");
    expect(await designsWithoutWide(ctx.org.id)).not.toContain(done.id);
    // a changed plan makes the old wide picture not count
    await db.itemDesign.update({ where: { id: done.id }, data: { plan: { ...(done.plan as object), ornament: (done.plan as { ornament?: string }).ornament === "flanked" ? "double" : "flanked" } } });
    expect(await wideCoverOf((await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } })))).toBeNull();
    await db.itemDesign.update({ where: { id: done.id }, data: { plan: done.plan as object } });

    // the big words: made once per approved text, the best first, nothing that repeats the name, a person's choice kept
    fake.leadAnswer = { leads: [{ he: "חתימת רבי עקיבא איגר", en: "Signature of Rabbi Akiva Eger", quote: "עקיבא איגר", kind: "signature" }, { he: "אמונת חכמים", en: "Emunat Chachamim", quote: null, kind: "title" }, { he: "דבר שלא כתוב בתיאור כלל", en: "x", quote: null, kind: "other" }] };
    expect(await ensureLeads(done.id)).toBe("made");
    const led = (await designView(ctx.admin, item.id, null)).design!.copy;
    expect(led.leadOptions!.map((o) => o.he)).toEqual(["חתימת רבי עקיבא איגר"]); // the name repeats the title and the third is not in the text
    expect([led.leadHe, led.leadEn]).toEqual(["חתימת רבי עקיבא איגר", "Signature of Rabbi Akiva Eger"]);
    expect(await ensureLeads(done.id)).toBe("have");
    // a cover without an English name: the next call completes it and leaves the big words as they are
    const unnamed = (await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } })).copy as Record<string, unknown>;
    await db.itemDesign.update({ where: { id: done.id }, data: { copy: { ...unnamed, titleEn: null } } });
    fake.leadAnswer = { titleEn: "Faith of the Sages", leads: [] };
    expect(await ensureLeads(done.id)).toBe("made");
    const named = (await designView(ctx.admin, item.id, null)).design!.copy;
    expect([named.titleEn, named.leadHe]).toEqual(["Faith of the Sages", "חתימת רבי עקיבא איגר"]);
    expect(await ensureLeads(done.id)).toBe("have");
    // an editor adds a fact to the approved headline: the big words are asked for again, and the new fact leads
    const before = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, select: { catalogHeadline: true } });
    await db.inventoryItem.update({ where: { id: item.id }, data: { catalogHeadline: `${before.catalogHeadline} עותק נדיר עם השער המוזהב` } });
    fake.leadAnswer = { leads: [{ he: "עותק נדיר עם השער המוזהב", en: "Rare copy with the gilded title page", quote: "עותק נדיר עם השער המוזהב", kind: "rarity", score: 9 }, { he: "חתימת רבי עקיבא איגר", en: "Signature of Rabbi Akiva Eger", quote: "עקיבא איגר", kind: "signature", score: 7 }] };
    expect(await ensureLeads(done.id)).toBe("made");
    const renewed = (await designView(ctx.admin, item.id, null)).design!.copy;
    expect(renewed.leadOptions!.map((o) => o.he)).toEqual(["עותק נדיר עם השער המוזהב", "חתימת רבי עקיבא איגר"]);
    expect([renewed.leadHe, renewed.leadEn]).toEqual(["עותק נדיר עם השער המוזהב", "Rare copy with the gilded title page"]);
    await db.inventoryItem.update({ where: { id: item.id }, data: { catalogHeadline: before.catalogHeadline } });
    fake.leadAnswer = { leads: [{ he: "חתימת רבי עקיבא איגר", en: "Signature of Rabbi Akiva Eger", quote: "עקיבא איגר", kind: "signature" }] };
    expect(await ensureLeads(done.id)).toBe("made");
    // an English line longer than the data allows is cut, never stored: a copy that does not fit its schema is thrown away whole
    fake.leadAnswer = { leads: [{ he: "חתימת רבי עקיבא איגר", en: "Signature of Rabbi Akiva Eger, the great authority of his generation, written in his own hand on the title page", quote: "עקיבא איגר", kind: "signature", score: 9 }] };
    expect(await ensureLeads(done.id, { force: true })).toBe("made");
    const stored = (await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } })).copy;
    expect(designCopySchema.safeParse(stored).success).toBe(true);
    expect((stored as { leadOptions: { en: string }[] }).leadOptions[0]!.en.length).toBeLessThanOrEqual(80);
    fake.leadAnswer = { leads: [{ he: "חתימת רבי עקיבא איגר", en: "Signature of Rabbi Akiva Eger", quote: "עקיבא איגר", kind: "signature" }] };
    expect(await ensureLeads(done.id, { force: true })).toBe("made");
    // years that contradict each other do not stop the cover or the big words: nothing is checked for a person, the cover is made
    // from what is written, without any year
    const contradictory = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, select: { catalogHeadline: true, catalogDescription: true } });
    await db.inventoryItem.update({ where: { id: item.id }, data: { catalogHeadline: `${contradictory.catalogHeadline} זולקווא תר"ח`, catalogDescription: `${contradictory.catalogDescription} נדפס בזולקווא, תקצ"ב.` } });
    fake.leadAnswer = { leads: [{ he: "נדפס בזולקווא תקצ״ב", en: "Printed in Zolkva 1832", quote: "תקצ\"ב", kind: "first_edition", score: 9 }, { he: "חתימת רבי עקיבא איגר", en: "Signature of Rabbi Akiva Eger", quote: "עקיבא איגר", kind: "signature", score: 8 }] };
    expect(await ensureLeads(done.id)).toBe("made");
    expect((await designView(ctx.admin, item.id, null)).design!.copy.leadOptions!.map((o) => o.he)).toEqual(["חתימת רבי עקיבא איגר"]);
    const made = await renderFinal(done.id);
    expect(made.status).toBe("READY");
    expect(made.warnings.join(" ")).toContain("שנים סותרות");
    expect((await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } })).status).toBe("READY");
    await db.inventoryItem.update({ where: { id: item.id }, data: { catalogHeadline: contradictory.catalogHeadline, catalogDescription: contradictory.catalogDescription } });
    fake.leadAnswer = { leads: [{ he: "חתימת רבי עקיבא איגר", en: "Signature of Rabbi Akiva Eger", quote: "עקיבא איגר", kind: "signature" }] };
    expect(await ensureLeads(done.id)).toBe("made");
    const chosen = await editDesign(ctx.editor, item.id, null, { action: "copy", copy: { ...led, leadHe: "עותק מיוחד", leadEn: "A special copy" } });
    expect(chosen.design!.copy.manual).toEqual(expect.arrayContaining(["leadHe", "leadEn"]));
    expect(await ensureLeads(done.id, { force: true })).toBe("made");
    expect((await designView(ctx.admin, item.id, null)).design!.copy.leadHe).toBe("עותק מיוחד"); // another round of the AI does not take the person's choice
    // only looking at another variation: a picture for the screen, and nothing saved, nothing queued
    const savedCopy = (await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } })).copy;
    const queued = await db.job.count({ where: { type: "DESIGN_RENDER" } });
    const looked = await tryLead(ctx.editor, item.id, null, { leadHe: "חתימת רבי עקיבא איגר", leadEn: "Signature of Rabbi Akiva Eger" });
    expect(looked.tried.url).toContain("kind=try");
    expect(await storage().exists(tryKey(ctx.org.id, done.id, looked.tried.hash, true))).toBe(true);
    expect((await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } })).copy).toEqual(savedCopy);
    expect(await db.job.count({ where: { type: "DESIGN_RENDER" } })).toBe(queued);
    // different big words are different pictures (the look really draws the words asked for)
    const other = await tryLead(ctx.editor, item.id, null, { leadHe: "עותק נדיר עם השער המוזהב", leadEn: "A rare copy" });
    expect(other.tried.hash).not.toBe(looked.tried.hash);
    const a = await storage().getBuffer(tryKey(ctx.org.id, done.id, looked.tried.hash, false));
    const b = await storage().getBuffer(tryKey(ctx.org.id, done.id, other.tried.hash, false));
    expect(a.equals(b)).toBe(false);
    // the same look again is there at once (nothing is drawn: the stored picture is untouched)
    const stamp = (await storage().getBuffer(tryKey(ctx.org.id, done.id, looked.tried.hash, false))).toString("base64");
    expect((await tryLead(ctx.editor, item.id, null, { leadHe: "חתימת רבי עקיבא איגר", leadEn: "Signature of Rabbi Akiva Eger" })).tried.hash).toBe(looked.tried.hash);
    expect((await storage().getBuffer(tryKey(ctx.org.id, done.id, looked.tried.hash, false))).toString("base64")).toBe(stamp);
    // choosing what was looked at: that picture becomes the preview at once, and the final one is queued
    const previewBefore = (await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } })).previewKey;
    const picked = await editDesign(ctx.editor, item.id, null, { action: "copy", copy: { ...(await designView(ctx.admin, item.id, null)).design!.copy, leadHe: "חתימת רבי עקיבא איגר", leadEn: "Signature of Rabbi Akiva Eger" }, lookHash: looked.tried.hash });
    expect(picked.design!.copy.leadHe).toBe("חתימת רבי עקיבא איגר");
    const afterPick = await db.itemDesign.findUniqueOrThrow({ where: { id: done.id } });
    expect(afterPick.previewKey).not.toBe(previewBefore);
    expect(await storage().exists(widePreviewKey(afterPick.previewKey!))).toBe(true);
    expect(afterPick.status).toBe("PENDING"); // the final picture follows in the background
    fake.leadAnswer = { leads: [] };

    // the inventory list shows the designed cover as a small picture, made together with the final image
    const row = async () => (await listInventory(ctx.editor, { q: item.inventoryNumber })).items.find((r) => r.id === item.id)!;
    expect((await row()).coverUrl).toContain(`/api/designs/${done.id}/thumb?v=`);
    const thumbKey = keys.designThumb(done.finalKey!);
    expect(await storage().exists(thumbKey)).toBe(true);
    expect((await sharp(await storage().getBuffer(thumbKey)).metadata()).width).toBe(320);
    // a cover made before the small pictures existed gets one when somebody first looks
    const older = done.finalKey!.replace("final-", "final-older-");
    await storage().putBuffer(older, await storage().getBuffer(done.finalKey!), "image/png");
    expect(await storage().exists(keys.designThumb(older))).toBe(false);
    expect(await designCopyKey(older, "thumb")).toBe(keys.designThumb(older));
    expect(await storage().exists(keys.designThumb(older))).toBe(true);
    // the screen copy: made with the final image, a fraction of its weight
    const screen = await storage().getBuffer(keys.designScreen(done.finalKey!));
    expect((await sharp(screen).metadata()).width).toBe(1600);
    expect(screen.length).toBeLessThan((await storage().getBuffer(done.finalKey!)).length);
    // choosing the plain photo, or a design that waits for a correction, shows the photo again
    await db.itemDesign.update({ where: { id: done.id }, data: { plainChosen: true } });
    expect((await row()).coverUrl).toBeNull();
    await db.itemDesign.update({ where: { id: done.id }, data: { plainChosen: false, status: "BLOCKED" } });
    expect((await row()).coverUrl).toBeNull();
    await db.itemDesign.update({ where: { id: done.id }, data: { status: "READY" } });
    const state = await db.itemAiState.findUniqueOrThrow({ where: { inventoryItemId: item.id } });
    expect(state.valuationStale).not.toBeNull();

    // editing again withdraws the approval: the old image is no longer publishable
    const v3 = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    await updateItem(ctx.editor, item.id, { catalogDescription: `${description}\n\nתוספת.` }, { expectedVersion: v3.detailsVersion });
    expect(await freshFinal((await findDesign(ctx.org.id, item.id, null))!)).toBe(false);

    // approved again after a small correction: nothing is chosen anew
    const plan = (await findDesign(ctx.org.id, item.id, null))!.plan;
    fake.requests = [];
    await approve(item.id);
    expect(directorCalls()).toHaveLength(0);
    expect((await findDesign(ctx.org.id, item.id, null))!.plan).toEqual(plan);
  }, 180_000);

  it("a person's choices survive another analysis; exports use the approved gallery and cover, never every source photo", async () => {
    const item = await newBook();
    await analyse(item.id);
    const lists = await listCategories(ctx.org.id);
    const halacha = lists.find((c) => c.name === "הלכה")!;
    await setItemCategories(ctx.editor, item.id, { primaryId: halacha.id, secondaryIds: [], attributeIds: [] });
    const before = await getItemGallery(ctx.org.id, item.id);
    // not the title page: removing it (and the close-up) leaves nothing that proves the signature
    const titlePage = before.pictures.find((p) => p.category === "TITLE_PAGE")!;
    const two = before.pictures.filter((p) => p.type === "photo" && p.assetId !== titlePage.assetId).slice(0, 2);
    const saved = await saveItemGallery(ctx.editor, item.id, { selected: two.map((p) => ({ assetId: p.assetId })), main: { assetId: two[1]!.assetId } });
    expect(saved.editedByPerson).toBe(true);
    expect(saved.warnings.map((w) => w.key)).toContain("f1"); // the only evidence of the signature was removed

    const catalog = await createCatalog(ctx.admin, { auctionHouseId: ctx.house.id, number: `A${Date.now() % 100000}`, name: "מבחן" });
    const v = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    await approveReview(ctx.admin, item.id, { detailsVersion: v.detailsVersion });
    const lot = await assignToCatalog(ctx.admin, item.id, { catalogId: catalog.id });

    const gallery = await effectiveLotGallery(lot.id);
    expect(gallery.source).toBe("book");
    expect(gallery.pictures).toHaveLength(2);
    expect(gallery.pictures[0]!.assetId).toBe(two[1]!.assetId);

    await finalizeItem(ctx.org.id, item.id, ctx.admin.userId);
    const lotDesign = (await findDesign(ctx.org.id, item.id, lot.id))!;
    await renderFinal(lotDesign.id);

    const job = await requestExport(ctx.admin, { scope: "lot", lotId: lot.id, variant: "catalog-jpeg", maxSize: 800, includeRaw: false, readableFolders: false });
    await runExportJob(job);
    const done = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(done.progressTotal).toBe(3); // the cover + the two chosen photos, not the four sources

    // the recommended price is only a recommendation until a person adopts it
    const lv = await lotValuation(ctx.admin, lot.id);
    expect(lv.startingPrice).toBeNull();
    await adoptRecommendedPrice(ctx.admin, lot.id, lv.book!.id, lv.priceVersion);
    expect((await lotValuation(ctx.admin, lot.id)).startingPrice).toBe("800.00");

    // categories chosen by a person are not overwritten by a re-analysis applied later; statistics count once
    expect((await itemCategories(item.id)).primary?.name).toBe("הלכה");
    const report = await categoryReport(ctx.org.id);
    expect(report.find((r) => r.category === "הלכה")!.items).toBe(1);
  }, 180_000);

  it("the price research switched off: no search, no estimate, and the book is not marked as partial", async () => {
    await savePipelineSettings(ctx.admin, { market: { enabled: false } });
    const searched: string[] = [];
    setWebSearchOverride(async (req) => {
      searched.push(req.schemaName);
      return search(req);
    });
    try {
      const item = await newBook();
      const run = await analyse(item.id);
      expect(run.status).toBe("COMPLETED");
      expect((run.progress as { stage: string }).stage).toBe("done");
      expect(searched).not.toContain("market_comparables");
      expect(await latestItemValuation(ctx.org.id, item.id)).toBeNull();
    } finally {
      setWebSearchOverride(search);
      await savePipelineSettings(ctx.admin, {});
    }
  }, 120_000);

  it("a failure late in the run keeps what was paid for: the retry reuses the finished stages", async () => {
    const item = await newBook();
    fake.fail = (req) => (req.schemaName === "catalog_composition" ? new ProviderError("auth", "OpenAI: מפתח ה-API נדחה (401)") : null);
    // a composition failure is partial: the analysis completes from the photos
    const first = await analyse(item.id);
    expect(first.status).toBe("COMPLETED");
    expect((first.progress as { stage: string }).stage).toBe("partial");
    const state = await getAiState(ctx.editor, item.id);
    expect(state.runs[0]!.progress?.stage).toBe("partial");

    // a run that fails outright after the visual stage: the next run does not look at the photos again
    const second = await newBook();
    let calls = 0;
    fake.requests = [];
    fake.fail = null;
    setWebSearchOverride(async () => {
      calls++;
      throw new Error("boom");
    });
    const { RunContext } = await import("@/server/ai/run-context");
    const original = RunContext.prototype.progress;
    RunContext.prototype.progress = async function (stage: string, ...rest) {
      if (stage === "compose") throw new Error("crash before composing");
      return original.call(this, stage, ...rest);
    };
    const failed = await analyse(second.id);
    RunContext.prototype.progress = original;
    expect(failed.status).toBe("FAILED");
    expect(fake.requests.filter((r) => r.schemaName === "item_analysis")).toHaveLength(1);
    expect(failed.inputTokens).toBe(3000); // usage of the failed run is recorded
    fake.requests = [];
    const retried = await analyse(second.id);
    expect(retried.status).toBe("COMPLETED");
    expect(fake.requests.map((r) => r.schemaName)).toEqual(["catalog_composition", "cover_director"]);
    expect(calls).toBeGreaterThan(0);
    setWebSearchOverride(search);
  }, 180_000);

  it("a truncated answer raises the budget, then splits; nothing is left unsent", async () => {
    const item = await newBook();
    fake.fail = (req) => (req.schemaName === "item_analysis" && req.images.filter((i) => !i.id.includes("-top") && !i.id.includes("-bottom")).length > 2 ? new ProviderError("truncated", "MAX_TOKENS") : null);
    const run = await analyse(item.id);
    expect(run.status).toBe("COMPLETED");
    const sent = new Set(fake.requests.filter((r) => r.schemaName !== "catalog_composition" && r.schemaName !== "cover_director").flatMap((r) => r.images.map((i) => i.id)));
    expect([...sent].sort()).toEqual(["img-01", "img-02", "img-02-bottom", "img-02-top", "img-03", "img-04"]);
    expect(fake.requests.some((r) => r.schemaName === "item_observations")).toBe(true);
  }, 120_000);

  it("a close-up's borders can be fixed by a person; the design editor refuses pictures of another book and re-verifies texts", async () => {
    const item = await newBook();
    const other = await newBook();
    await analyse(item.id);
    const crop = (await itemCrops(ctx.org.id, item.id)).find((c) => c.kind === "signature")!;
    const moved = await updateCrop(ctx.editor, crop.id, { box: { x: 0.1, y: 0.1, w: 0.6, h: 0.5 } });
    expect(moved.source).toBe("MANUAL");
    expect(moved.lowResolution).toBe(false);
    await expect(updateCrop(ctx.editor, crop.id, { box: { x: 300, y: 10, w: 200, h: 100 } })).rejects.toThrow(/יחסיים/);
    await approve(item.id);

    const view = await designView(ctx.editor, item.id, null);
    const otherAsset = (await db.photoAsset.findFirstOrThrow({ where: { inventoryItemId: other.id } })).id;
    const plan = { ...view.design!.plan!, images: [{ ...view.design!.plan!.images[0]!, ref: `a:${otherAsset}` }] };
    await expect(editDesign(ctx.editor, item.id, null, { action: "plan", plan })).rejects.toThrow(/אינה שייכת/);

    // a composition kept beside the layout that points at a photo deleted since does not stop the save: it is dropped
    const gone = await db.photoAsset.create({ data: { organizationId: ctx.org.id, inventoryItemId: item.id, category: "EXTERIOR", captureId: crypto.randomUUID(), source: "IMPORT", sequence: 9000, sortOrder: 9000, capturedAt: new Date(), deletedAt: new Date() } });
    const own = view.design!.plan!;
    const stale = { arrangement: "x", images: [{ ...own.images[0]!, ref: `a:${gone.id}` }] };
    const mixed = { arrangement: "y", images: [{ ...own.images[0]!, ref: `a:${gone.id}` }, own.images[0]!] };
    const saved = await editDesign(ctx.editor, item.id, null, { action: "plan", plan: { ...own, alternatives: [...own.alternatives, stale, mixed] } });
    expect(saved.design!.plan!.alternatives).toHaveLength(own.alternatives.length + 1);
    expect(saved.design!.plan!.alternatives.at(-1)).toMatchObject({ arrangement: "y" });
    expect(saved.design!.plan!.alternatives.at(-1)!.images).toHaveLength(1);
    // the others stay as they were, for the "another variation" below
    await editDesign(ctx.editor, item.id, null, { action: "plan", plan: own });

    const copy = { ...view.design!.copy, hookHe: "נדיר ביותר!", badges: ["RARE" as const] };
    const edited = await editDesign(ctx.editor, item.id, null, { action: "copy", copy });
    // what a person writes by hand is shown as written (the person vouches for it), and remembered as theirs
    expect(edited.design!.verified.hookHe).toBe("נדיר ביותר!");
    expect(edited.design!.verified.badges).toEqual(["RARE"]);
    expect(edited.design!.copy.manual).toEqual(expect.arrayContaining(["hookHe", "badges"]));
    // a field the person did not touch is still checked against the approved text
    expect(edited.design!.copy.manual).not.toContain("titleHe");
    const varied = await editDesign(ctx.editor, item.id, null, { action: "variation", family: "dark" });
    expect(varied.design!.plan!.family).toBe("dark");
    // another variation moves to the director's other composition: a different number of pictures
    const next = await editDesign(ctx.editor, item.id, null, { action: "variation" });
    expect(next.design!.plan!.images).toHaveLength(3);
    expect(next.design!.plan!.arrangement).toBe("pile");
    // no model call for any of this
    expect(directorCalls()).toHaveLength(2);

    // saving each of those edits queued the final pictures (the ordinary and the wide one) at once: no separate production step
    expect(next.design!.status).toBe("PENDING");
    expect(await db.job.count({ where: { type: "DESIGN_RENDER", payload: { path: ["designId"], equals: next.design!.id } } })).toBeGreaterThan(0);
    // (the queued picture is not drawn in this test: the design is put back to the state of a finished one)
    await db.itemDesign.update({ where: { id: next.design!.id }, data: { status: "STALE" } });

    // "choose the pictures again": in the background, one call, back to the recommended composition
    const queued = await editDesign(ctx.editor, item.id, null, { action: "direct" });
    expect(queued.design!.status).toBe("PENDING");
    await expect(editDesign(ctx.editor, item.id, null, { action: "direct" })).rejects.toThrow(/כבר בעבודה/);
    const job = await db.job.findFirstOrThrow({ where: { type: "DESIGN_RENDER", payload: { path: ["mode"], equals: "direct" } }, orderBy: { createdAt: "desc" } });
    await runDirectionJob(job);
    expect(directorCalls()).toHaveLength(3);
    const again = (await findDesign(ctx.org.id, item.id, null))!;
    // the new design is final at once, and it is not simply what was shown before
    expect(again.status).toBe("READY");
    expect(again.error).toBeNull();
    expect((again.plan as unknown as DesignPlan).images).toHaveLength(2);
    expect((again.plan as unknown as DesignPlan).panelSide).not.toBe(next.design!.plan!.panelSide);
  }, 180_000);
});
