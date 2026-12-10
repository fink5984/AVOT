/* AI 2.0, the pure parts: queue order, model budgets, boxes, gallery guard, estimate guard, cover text verification, plan and HTML. */
import { describe, expect, it } from "vitest";
import { effectivePriority, laneOf, PRIORITY, concurrencyFromEnv } from "@/server/jobs/lanes";
import { budgetsFor, capabilitiesFor, imageTokens } from "@/server/ai/capabilities";
import { GALLERY_HARD_MAX, guardCategories, guardGallery, iou, unzoom, validBox, visualFacts } from "@/server/ai/composition";
import { guardEstimate, marketAnswerZ, priceOnPage, vetComparables, type Comparable } from "@/server/ai/valuation";
import { autoCopy, badgeSupported, containsPhrase, contentHashOf, lotCopy, verifyCopy, yearConflict, withGlossBadge, yearsIn } from "@/server/design/content";
import { ARRANGEMENTS, PAGE_ARRANGEMENTS, arrangementFits, makePlan, planSchema, variationBrief, type PlanPicture } from "@/server/design/plan";
import { compositionsOf, guardDirected } from "@/server/ai/cover-director";
import { buildHtml, type EmbeddedPicture, englishLines } from "@/server/design/html";
import { emptyCopy, type DesignCopy } from "@/server/design/types";
import { keepItemOnly, squareUp, straightenPage, trimToItem, validQuad } from "@/server/design/mask";
import sharp from "sharp";
import { resolvePipelineSettings } from "@/server/ai/pipeline-settings";
import type { AnalysisResult } from "@/server/ai/schema";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("queue order", () => {
  const at = (min: number) => new Date(Date.now() - min * 60_000);
  it("lanes keep a focused fix apart from book analyses", () => {
    expect(laneOf("AI_REWRITE")).toBe("interactive");
    expect(laneOf("AI_ANALYZE")).toBe("analysis");
    expect(laneOf("PROCESS_FINAL")).toBe("image");
    expect(laneOf("DESIGN_RENDER")).toBe("render");
  });
  it("urgency first; waiting raises low priority work but never above a focused fix", () => {
    const fresh = (priority: number) => effectivePriority({ type: "AI_ANALYZE", priority, runAfter: at(0) });
    expect(fresh(PRIORITY.manualAnalysis)).toBeGreaterThan(fresh(PRIORITY.autoAnalysis));
    expect(fresh(PRIORITY.autoAnalysis)).toBeGreaterThan(fresh(PRIORITY.backfill));
    const oldBackfill = effectivePriority({ type: "AI_ANALYZE", priority: PRIORITY.backfill, runAfter: at(600) });
    expect(oldBackfill).toBeGreaterThan(fresh(PRIORITY.autoAnalysis));
    expect(oldBackfill).toBeLessThan(PRIORITY.focusedFix);
  });
  it("concurrency comes from the environment within bounds", () => {
    expect(concurrencyFromEnv({}).analysis).toBe(4);
    expect(concurrencyFromEnv({ JOB_CONCURRENCY_ANALYSIS: "7", JOB_CONCURRENCY_INTERACTIVE: "99" })).toMatchObject({ analysis: 7, interactive: 2 });
  });
});

describe("model budgets", () => {
  it("no arbitrary 16-image / 14MB limit for a capable model; 64k output; a high input budget", () => {
    const g = budgetsFor(capabilitiesFor("gemini", "gemini-3-flash-preview"));
    expect(g.maxImages).toBeGreaterThanOrEqual(50);
    expect(g.maxOutputTokens).toBe(64_000);
    expect(g.maxInputTokens).toBeGreaterThanOrEqual(500_000);
    expect(g.filesApi).toBe(true);
    const o = budgetsFor(capabilitiesFor("openai", "gpt-5.4-mini"));
    expect(o.maxInputTokens).toBe(400_000 - 64_000 - 4_000);
  });
  it("an unknown model stays conservative; explicit settings and environment win", () => {
    expect(budgetsFor(capabilitiesFor("openai", "some-new-model"))).toMatchObject({ maxImages: 16, maxOutputTokens: 16_000 });
    expect(budgetsFor(capabilitiesFor("gemini", "gemini-3.8-flash"), { maxImagesPerRequest: 2 }, { maxImagesPerRequest: 9 }).maxImages).toBe(2);
    expect(budgetsFor(capabilitiesFor("gemini", "gemini-3.8-flash"), {}, { maxImagesPerRequest: 9 }).maxImages).toBe(9);
  });
  it("image tokens", () => {
    expect(imageTokens("gemini", { width: 4000, height: 3000, detail: "high" })).toBe(1120);
    expect(imageTokens("openai", { width: 1024, height: 1024, detail: "auto" })).toBe(Math.ceil(1024 * 1.2));
  });
  it("stored settings that are partial or broken fall back to defaults", () => {
    expect(resolvePipelineSettings({ gallery: { targetMin: 9 } }, {}).gallery).toMatchObject({ targetMin: 9, targetMax: 12 });
    expect(resolvePipelineSettings({ limits: { requestsPerMinute: "x" } }, {}).limits.requestsPerMinute).toBe(120);
    expect(resolvePipelineSettings(null, { BOOK_AI_PIPELINE: "1" }).enabled).toBe(false);
  });
});

describe("boxes and the gallery guard", () => {
  it("only relative boxes are accepted: pixels and 0..1000 are rejected, never guessed", () => {
    expect(validBox({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 })).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
    expect(validBox({ x: 100, y: 200, w: 300, h: 40 })).toBeNull();
    expect(validBox({ x: 120, y: 5, w: 900, h: 900 })).toBeNull();
    expect(validBox({ x: 0.5, y: 0.5, w: 0.001, h: 0.2 })).toBeNull();
    expect(validBox({ x: 0.9, y: 0.9, w: 0.5, h: 0.5 })).toEqual({ x: 0.9, y: 0.9, w: 0.1, h: 0.1 });
  });
  it("a box given on a zoomed half is mapped onto the full image", () => {
    const bottom = { x: 0, y: 0.45, w: 1, h: 0.55 };
    expect(unzoom({ x: 0.2, y: 0, w: 0.4, h: 0.5 }, bottom)).toEqual({ x: 0.2, y: 0.45, w: 0.4, h: 0.275 });
    expect(unzoom({ x: 0.2, y: 0.3, w: 0.4, h: 0.5 }, null)).toEqual({ x: 0.2, y: 0.3, w: 0.4, h: 0.5 });
    expect(iou({ x: 0, y: 0, w: 1, h: 1 }, { x: 0, y: 0, w: 1, h: 1 })).toBe(1);
  });
  const sent = [
    { id: "img-01", assetId: "A", zoomOf: null, zoomBox: null },
    { id: "img-02", assetId: "B", zoomOf: null, zoomBox: null },
    { id: "img-02-top", assetId: "B", zoomOf: "img-02", zoomBox: { x: 0, y: 0, w: 1, h: 0.55 } },
    { id: "img-03", assetId: "C", zoomOf: null, zoomBox: null },
  ];
  const result = {
    imagesReviewed: [
      { imageId: "img-01", shows: "כריכה", usable: true, role: "cover", quality: "good" },
      { imageId: "img-02", shows: "שער", usable: true, role: "title_page", quality: "good" },
      { imageId: "img-03", shows: "חתימה", usable: true, role: "signature", quality: "acceptable" },
    ],
    findings: [
      { kind: "signature", imageIds: ["img-03"], transcription: "פלוני", reading: "probable", importance: "main", region: { imageId: "img-02-top", x: 0.1, y: 0.5, w: 0.2, h: 0.1 } },
      { kind: "stamp", imageIds: ["img-99"], transcription: "חותמת", reading: "uncertain", importance: "secondary", region: null },
    ],
    cropCandidates: [{ imageId: "img-02", kind: "signature", x: 0.1, y: 0.275, w: 0.2, h: 0.055, caption: null, reason: null, confidence: "high" }],
  } as unknown as AnalysisResult;
  it("keys, zoom mapping and merging of the same area; findings without a real image are visible", () => {
    const facts = visualFacts(result, sent);
    expect(facts.findings.map((f) => f.key)).toEqual(["f1", "f2"]);
    expect(facts.crops).toHaveLength(1); // the finding's box and the candidate are the same area
    expect(facts.crops[0]).toMatchObject({ imageId: "img-02", assetId: "B", box: { x: 0.1, y: 0.275, w: 0.2, h: 0.055 }, findingKey: "f1" });
    const g = guardGallery({ images: [{ id: "img-99", reason: "x", evidenceFor: [] }, { id: "img-01", reason: "כריכה", evidenceFor: [] }], main: "img-99", missingEvidence: [] }, facts, new Set());
    // invented ids dropped, the title page added, the signature's picture added as evidence, the stamp reported as unproven
    expect(g.items.map((i) => i.ref).sort()).toEqual(["img-01", "img-02", "img-03"]);
    expect(g.items.find((i) => i.ref === "img-03")!.evidenceFor).toEqual(["f1"]);
    expect(g.missingEvidence.join(" ")).toContain("f2");
    expect(g.main).toBe("img-02");
  });
  it("a book's gallery never holds more than 15 pictures: the cover, the title page and the main one stay, then the proofs, then the model's order", () => {
    const images = Array.from({ length: 40 }, (_, i) => ({ id: `img-${String(i + 1).padStart(2, "0")}`, role: i === 0 ? "cover" : i === 1 ? "title_page" : "inner_page", quality: "good", duplicateOf: null }));
    const facts = { images, crops: [], findings: [{ key: "f1", importance: "main", imageIds: ["img-40"], transcription: "הגהה" }] } as unknown as ReturnType<typeof visualFacts>;
    const g = guardGallery({ images: images.map((i) => ({ id: i.id, reason: "x", evidenceFor: i.id === "img-40" ? ["f1"] : [] })), main: "img-02", missingEvidence: [] }, facts, new Set());
    expect(g.items).toHaveLength(GALLERY_HARD_MAX);
    const refs = g.items.map((i) => i.ref);
    expect(refs).toEqual(expect.arrayContaining(["img-01", "img-02", "img-40"]));
    expect(refs.slice(0, 3)).toEqual(["img-01", "img-02", "img-03"]); // the model's order is kept
    // under the limit nothing is dropped
    expect(guardGallery({ images: images.slice(0, 12).map((i) => ({ id: i.id, reason: "x", evidenceFor: [] })), main: "img-02", missingEvidence: [] }, { ...facts, findings: [] }, new Set()).items).toHaveLength(12);
  });
  it("categories only from the lists; the primary is never repeated", () => {
    expect(guardCategories({ primary: "המצאה", secondary: ["קבלה", "קבלה", "מוסר"], attributes: ["חתימה", "x"], confidence: "high" }, { categories: ["קבלה", "מוסר"], attributes: ["חתימה"] })).toMatchObject({ primary: "קבלה", secondary: ["מוסר"], attributes: ["חתימה"] });
  });
});

describe("price estimate guard", () => {
  const c = (over: Partial<Comparable>): Comparable => ({ id: "c1", house: "קדם", saleName: null, lot: "1", url: "https://a.example.com/1", saleDate: null, description: "", printYear: null, edition: null, condition: null, features: null, openingPrice: 200, hammerPrice: 800, totalPrice: null, currency: "USD", sold: "sold", match: "same_edition", differences: null, priceSource: null, verification: "price_on_page", verifiedAt: "", ...over });
  const raw = { low: 500, high: 900, mid: 2000, opening: 700, confidence: "high" as const, rationale: "x", warning: null, factorsUp: [], factorsDown: [] };

  it("without a completed, verified sale there are no numbers - whatever the model said", () => {
    for (const list of [[], [c({ sold: "unsold", hammerPrice: null })], [c({ sold: "unknown" })], [c({ verification: "unverified" })], [c({ verification: "site_returned" })]]) {
      expect(guardEstimate(raw, list, "USD")).toMatchObject({ status: "INSUFFICIENT", low: null, high: null, opening: null });
    }
  });
  it("order is repaired, the opening is never above the low estimate, one sale = low confidence", () => {
    const e = guardEstimate({ ...raw, low: 900, high: 500 }, [c({})], "USD");
    expect(e).toMatchObject({ status: "OK", low: 500, high: 900, mid: 900, opening: 500, confidence: "low" });
    expect(guardEstimate(raw, [c({}), c({ id: "c2" })], "USD").confidence).toBe("high");
    expect(guardEstimate(raw, [c({ match: "similar_item" }), c({ id: "c2", match: "similar_item" })], "USD").confidence).toBe("low");
  });
  it("only links the search returned survive; an unsold lot carries no sale price", () => {
    const answer = marketAnswerZ.parse({ comparables: [{ house: "קדם", url: "https://k.example.com/lot/1", sold: "unsold", hammerPrice: "1,200", openingPrice: 100 }, { house: "אחר", url: "https://made-up.example.com/2", sold: "sold", hammerPrice: 5 }], notes: [] });
    const v = vetComparables(answer, [{ url: "https://k.example.com/lot/1" }], { max: 10, at: "now" });
    expect(v.comparables).toHaveLength(1);
    expect(v.dropped).toBe(1);
    expect(v.comparables[0]).toMatchObject({ hammerPrice: null, openingPrice: 100, verification: "link_returned" });
  });
  it("a price counts as verified only when the figure is on the page", () => {
    const page = `<p>${"מילים ".repeat(120)}</p><b>נמכר ב-$1,250</b>`;
    expect(priceOnPage(page, c({ hammerPrice: 1250 }))).toBe(true);
    expect(priceOnPage(page, c({ hammerPrice: 125 }))).toBe(false);
    expect(priceOnPage(page, c({ hammerPrice: 250 }))).toBe(false);
    expect(priceOnPage("<p>x</p>", c({}))).toBeNull();
  });
});

describe("cover texts are verified against the approved catalog text", () => {
  const headline = "חתימת רבי עקיבא איגר על ספר אמונת חכמים";
  const description = 'ספר אמונת חכמים. זולקווא, תקצ"ב [1832].\nבשער חתימת רבי עקיבא איגר.\nאינה מהדורה ראשונה. ללא הקדשה.';
  const old: DesignCopy = {
    ...emptyCopy("אמונת חכמים"),
    placeHe: "זולקווא",
    yearHe: 'תר"ח',
    yearEn: "1848",
    authorHe: "רבי משה סופר",
    hookHe: "חתימת רבי משה סופר",
    badges: ["SIGNATURE", "FIRST_EDITION", "DEDICATION"],
    quotes: { yearHe: 'זולקווא, תר"ח', authorHe: "רבי משה סופר" },
    captions: { x: { he: "חתימת רבי משה סופר", en: "signature", quote: "בשער חתימת רבי משה סופר" }, y: { he: "חתימה בשער", en: null, quote: null } },
  };

  it("MANDATORY: an old year and an old signer never appear once the text was corrected", () => {
    const v = verifyCopy(old, { headline, description });
    const shown = JSON.stringify(v.copy);
    for (const wrong of ["1848", 'תר"ח', "משה סופר"]) expect(shown).not.toContain(wrong);
    expect(v.copy).toMatchObject({ titleHe: "אמונת חכמים", placeHe: "זולקווא", yearHe: null, yearEn: null, authorHe: null, hookHe: null });
    expect(v.copy.badges).toEqual(["SIGNATURE"]); // not first edition ("אינה"), not dedication ("ללא")
    expect(Object.keys(v.copy.captions)).toEqual(["y"]);
    expect(v.needsRefresh).toBe(true);
  });
  it("a year still mentioned elsewhere is not shown when its sentence changed", () => {
    const moved = 'ספר אמונת חכמים. זולקווא, תקצ"ב.\nנדפס לראשונה בשנת תר"ח.';
    expect(verifyCopy(old, { headline: "אמונת חכמים", description: moved }).copy.yearHe).toBeNull();
  });
  it("a headline and a description with different years: no year at all", () => {
    expect(yearConflict('אמונת חכמים - זולקווא תר"ח', 'זולקווא, תקצ"ב.')).toBe(true);
    const v = verifyCopy({ ...emptyCopy("אמונת חכמים"), yearHe: 'תקצ"ב' }, { headline: 'אמונת חכמים תר"ח', description: 'אמונת חכמים. תקצ"ב' });
    expect(v.copy.yearHe).toBeNull();
  });
  it("an unchanged text keeps everything; the name falls back to the approved headline", () => {
    const fine = verifyCopy({ ...emptyCopy("אמונת חכמים"), yearHe: 'תקצ"ב', yearEn: "1832", placeHe: "זולקווא", quotes: { yearHe: 'זולקווא, תקצ"ב' } }, { headline, description });
    expect(fine.issues).toEqual([]);
    const renamed = verifyCopy({ ...emptyCopy("ספר שאינו כאן"), titleEn: "Old" }, { headline: "מעשה רוקח - אמסטרדם", description: "ספר מעשה רוקח." });
    expect(renamed.copy).toMatchObject({ titleHe: "מעשה רוקח", titleEn: null });
  });
  it("a Hebrew year beside a civil year it cannot be: no year on the cover", async () => {
    const { mismatchedYears } = await import("@/server/design/content");
    expect(mismatchedYears('זולקווא, תרט"ו [1848].')).toEqual([{ hebrew: 'תרט"ו', civil: "1848" }]);
    expect(mismatchedYears('זולקווא, תר"ח [1848]. אמשטרדם תקע"ב (1812)')).toEqual([]);
    expect(yearConflict("ספר", 'תרט"ו [1848]')).toBe(true);
  });
  it("years in both calendars, prefixes, badges and a deterministic copy without AI", () => {
    expect(yearsIn('תקע"ב [1812]').map((y) => y.civil.at(-1))).toEqual([1812, 1812]);
    expect(containsPhrase("נדפס בזולקווא", "זולקווא")).toBe(true);
    expect(containsPhrase("זולקוואי", "זולקווא")).toBe(false);
    expect(badgeSupported("STAMP", "עם חותמת בעלים")).toBe(true);
    expect(badgeSupported("SIGNATURE", "אין חתימה")).toBe(false);
    expect(badgeSupported("MANUSCRIPT", "מכתב מרבי פלוני")).toBe(false);
    const a = autoCopy({ headline, description }, { title: "אמונת חכמים", printPlace: "זולקווא", author: "מחבר שאינו בטקסט" });
    expect(a).toMatchObject({ titleHe: "אמונת חכמים", placeHe: "זולקווא", authorHe: null, yearHe: 'תקצ"ב' });
    expect(contentHashOf("a", "b")).not.toBe(contentHashOf("a", "c"));
  });

  it("a lot of several books gets a few words for a title, and no year that is only one book's", () => {
    const headline = 'אוסף נרחב של כתב העת \'הפרדס\' - 49 חוברות - תש"ט-תשנ"ד';
    const lot = lotCopy({ headline, description: "חוברות משנים שונות." });
    expect(lot.titleHe.split(" ").length).toBeLessThanOrEqual(5);
    expect([lot.yearHe, lot.yearEn]).toEqual([null, null]);
    expect(lotCopy({ headline: 'ארבעה כרכים, תרע"ט', description: "" }).yearHe).toBe('תרע"ט');
  });
});

describe("layout plan and the page", () => {
  const pictures: PlanPicture[] = [
    { ref: `a:${id(1)}`, role: "title_page", isCrop: false },
    { ref: `a:${id(2)}`, role: "cover", isCrop: false },
    { ref: `a:${id(3)}`, role: "inner_page", isCrop: false },
    { ref: `c:${id(9)}`, role: "signature", isCrop: true },
  ];
  const copy: DesignCopy = { ...emptyCopy('<img src=x onerror=alert(1)>"&'), hookHe: "</style><script>alert(2)</script>", badges: ["SIGNATURE"] };

  it("deterministic; neighbours do not repeat; the material close-up is always there", () => {
    const brief = { family: "split" as const, main: [pictures[0]!.ref], magnify: [{ ref: pictures[3]!.ref, shape: "oval" as const }] };
    const a = makePlan(pictures, brief, copy, { seedKey: "k" });
    expect(makePlan(pictures, brief, copy, { seedKey: "k" })).toEqual(a);
    expect(planSchema.parse(a)).toEqual(a);
    for (let i = 0; i < 40; i++) {
      const p = makePlan(pictures, brief, copy, { seedKey: `item-${i}`, history: [a] });
      expect(p.magnifiers.map((m) => m.ref)).toEqual([pictures[3]!.ref]); // never a matter of chance
      expect(p.palette).not.toBe(a.palette);
      expect(p.panelSide).not.toBe(a.panelSide); // the text changes sides
      expect(p.heFont).not.toBe(a.heFont);
      const free = makePlan(pictures, null, copy, { seedKey: `item-${i}`, history: [a] });
      expect(free.family).not.toBe(a.family);
    }
    expect(makePlan(pictures, brief, copy, { seedKey: "k", shuffle: 3 })).not.toEqual(a);
  });
  it("a plan cannot carry paths, URLs or unknown styles", () => {
    const a = makePlan(pictures, null, copy, { seedKey: "k" });
    expect(planSchema.safeParse({ ...a, images: [{ ...a.images[0]!, ref: "file:///etc/passwd" }] }).success).toBe(false);
    expect(planSchema.safeParse({ ...a, images: [{ ...a.images[0]!, ref: "a:https://evil.example.com/x.png" }] }).success).toBe(false);
    expect(planSchema.safeParse({ ...a, palette: "red;background:url(x)" }).success).toBe(false);
    expect(planSchema.safeParse({ ...a, panelWidth: 5000 }).success).toBe(false);
  });
  it("every text is escaped and the page may load nothing but its own embedded assets", () => {
    const pic: EmbeddedPicture = { uri: "data:image/png;base64,AAAA", width: 100, height: 150, paper: "#eeddcc", isCrop: false };
    const plan = makePlan(pictures, { family: "split", main: [pictures[0]!.ref], magnify: [] }, copy, { seedKey: "x" });
    plan.hook = "strip";
    const html = buildHtml({ plan, copy, pictures: new Map(pictures.map((p) => [p.ref, pic])), branding: { houseName: "<b>x</b>", marks: null, lotNumber: 7 }, fontsCss: "" });
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;/style&gt;&lt;script&gt;");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/(src|href)="(https?|file):/);
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});

describe("found by the live check", () => {
  it("a market answer with a string where a list is expected is still read", async () => {
    const { coerceMarketAnswer } = await import("@/server/ai/valuation");
    expect(marketAnswerZ.parse(coerceMarketAnswer({ comparables: [{ house: "x" }], notes: "no sales" }))).toMatchObject({ notes: ["no sales"] });
    expect(marketAnswerZ.parse(coerceMarketAnswer([{ house: "x" }])).comparables).toHaveLength(1);
    expect(marketAnswerZ.parse(coerceMarketAnswer({})).comparables).toEqual([]);
  });
  it("category names with a quote mark never reach the schema as one, and map back", async () => {
    const { compositionSchema, guardCategories } = await import("@/server/ai/composition");
    const c = { categories: ['שו"ת', 'תנ"ך', "מוסר"], attributes: ["חתימה"], gallery: { targetMin: 7, targetMax: 12, policy: "" }, families: ["split" as const], currency: "USD", designWanted: true };
    const enums: string[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== "object") return;
      for (const [k, x] of Object.entries(v)) {
        if (k === "enum") enums.push(...(x as unknown[]).filter((s): s is string => typeof s === "string"));
        walk(x);
      }
    };
    walk(compositionSchema(c));
    expect(enums.filter((s) => /["\\]/.test(s))).toEqual([]);
    expect(guardCategories({ primary: "שו״ת", secondary: ["תנ״ך"], attributes: [], confidence: "high" }, c)).toMatchObject({ primary: 'שו"ת', secondary: ['תנ"ך'] });
  });
  it("markup never reaches the catalog; magnifiers are details only; a main finding is always magnified", async () => {
    const { cleanComposition, designMagnifiers, sameArea } = await import("@/server/ai/composition");
    const cleaned = cleanComposition({ headline: "## **x**", description: "נדפס ב**זולקווא** בשנת **תר\"ח**.", conditionNotes: null, boldPhrases: [], highlight: { main: "**y**" } } as never);
    expect(cleaned).toMatchObject({ headline: "x", description: 'נדפס בזולקווא בשנת תר"ח.', boldPhrases: ["זולקווא", 'תר"ח'], highlight: { main: "y" } });
    const facts = { findings: [{ key: "f1", importance: "main" }], crops: [{ key: "c1", kind: "title_page", findingKey: null, box: { x: 0, y: 0, w: 0.8, h: 0.9 } }, { key: "c2", kind: "stamp", findingKey: "f1", box: { x: 0.1, y: 0.8, w: 0.3, h: 0.1 } }] } as never;
    const picked = designMagnifiers([{ key: "c1", shape: "rect", captionHe: null, captionEn: null, quote: null }], facts);
    expect(picked.map((m) => m.key)).toEqual(["c2"]);
    expect(sameArea({ x: 0.2, y: 0.8, w: 0.3, h: 0.1 }, { x: 0.15, y: 0.8, w: 0.4, h: 0.15 })).toBe(true);
    expect(sameArea({ x: 0.1, y: 0.1, w: 0.1, h: 0.1 }, { x: 0, y: 0, w: 0.9, h: 0.9 })).toBe(false); // a detail inside a whole page stays its own area
  });
  it("the Hebrew year is shown without the civil year in brackets; a long hook gets no ribbon", () => {
    const text = { headline: "אמונת חכמים", description: 'זולקווא, תר"ח [1848].' };
    expect(verifyCopy({ ...emptyCopy("אמונת חכמים"), yearHe: 'תר"ח [1848]', yearEn: "1848" }, text).copy).toMatchObject({ yearHe: 'תר"ח', yearEn: "1848" });
    const long = { ...emptyCopy("x"), hookHe: "שני חיבורים רבניים חשובים במהדורת זולקווא נאה", badges: ["TWO_WORKS" as const] };
    const pics: PlanPicture[] = [{ ref: `a:${id(1)}`, role: "title_page", isCrop: false }];
    for (let i = 0; i < 20; i++) expect(makePlan(pics, null, long, { seedKey: `k${i}` }).hook).not.toBe("ribbon");
  });
});

describe("a richer cover: background text, facts and a clean cut-out", () => {
  const text = { headline: "אגרת מוסר - פיעטרקוב תרע\"ב", description: "ספר אגרת מוסר. פיעטרקוב תרע\"ב. חותמת והגהות הרב ברוך רובין. מצורף ספר נחלי דבש, לעמברג תרפ\"ט." };

  it("keeps the sentences the description supports and drops the others, old values included", () => {
    const v = verifyCopy({ ...emptyCopy("אגרת מוסר"), aboutHe: "כרך ובו אגרת מוסר. חתימת רבי משה סופר. בעותק חותמת והגהות הרב ברוך רובין." }, text);
    expect(v.copy.aboutHe).toBe("כרך ובו אגרת מוסר. בעותק חותמת והגהות הרב ברוך רובין.");
    expect(v.needsRefresh).toBe(true);
  });

  it("a year of one work is never written beside another", () => {
    const v = verifyCopy(
      {
        ...emptyCopy("אגרת מוסר"),
        points: [
          { he: "נחלי דבש · לעמברג תרפ\"ט", quote: "מצורף ספר נחלי דבש, לעמברג תרפ\"ט." },
          { he: "נחלי דבש · תרע\"ב", quote: "מצורף ספר נחלי דבש, לעמברג תרפ\"ט." },
        ],
      },
      text,
    );
    expect(v.copy.points.map((p) => p.he)).toEqual(["נחלי דבש · לעמברג תרפ\"ט"]);
  });

  it("removes a strip of studio wall and a crumb from a cut-out, and trims to the book", async () => {
    const block = (w: number, h: number) => ({ create: { width: w, height: h, channels: 4 as const, background: { r: 120, g: 90, b: 60, alpha: 1 } } });
    const png = await sharp({ create: { width: 800, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([
        { input: await sharp(block(300, 360)).png().toBuffer(), left: 120, top: 100 },
        { input: await sharp(block(30, 500)).png().toBuffer(), left: 770, top: 100 },
        { input: await sharp(block(10, 10)).png().toBuffer(), left: 600, top: 560 },
      ])
      .png()
      .toBuffer();
    const cleaned = await keepItemOnly(png);
    expect((await sharp(cleaned).metadata()).width).toBe(800); // the geometry stays, areas marked on the photo still fit
    const m = await sharp(await trimToItem(cleaned)).metadata();
    expect(m.width!).toBeGreaterThanOrEqual(300);
    expect(m.width!).toBeLessThan(330);
    expect(m.height!).toBeLessThan(390);
  });
});

describe("several works in one volume, and a person's glosses", () => {
  const text = { headline: "חותמת והגהות הרב ברוך רובין", description: "לוט ספרים כרוכים ביחד. ספר נחלי דבש מהדורה ראשונה. חיבור אור חדש." };
  const base = { ...emptyCopy("נחלי דבש"), multiWork: true, points: [{ he: "נחלי דבש", quote: null }, { he: "אור חדש", quote: null }], badges: ["FIRST_EDITION" as const, "STAMP" as const, "GLOSSES" as const] };

  it("counts the works itself, tells the glosses first and does not give one work's first edition to the volume", () => {
    const v = verifyCopy(base, { ...text, bookTitle: "נחלי דבש ואור חדש" });
    expect(v.copy.volumeHe).toBe("שני ספרים בכרך אחד");
    // a work of the title is not in the list: no number that could be wrong
    expect(verifyCopy(base, { ...text, bookTitle: "נחלי דבש אור חדש וקול שמחה" }).copy.volumeHe).toBe("כמה ספרים בכרך אחד");
    expect(v.copy.badges).toEqual(["GLOSSES", "STAMP"]);
  });

  it("says nothing about a shared binding the description does not state", () => {
    expect(verifyCopy(base, { headline: text.headline, description: "ספר נחלי דבש. חיבור אור חדש." }).copy.volumeHe).toBeNull();
  });

  it("a printed commentary is not a handwritten gloss", () => {
    expect(badgeSupported("GLOSSES", "שולחן ערוך עם הגהות הגאון")).toBe(false);
    expect(badgeSupported("GLOSSES", "חותמת והגהות הגאון רבי ברוך")).toBe(true);
    // handwriting said a few words away from the glosses, before or after them
    expect(badgeSupported("GLOSSES", "עם למעלה מ-50 הגהות בעצם כתב יד הגה\"ק")).toBe(true);
    expect(badgeSupported("GLOSSES", "עם עשרות הגהות בכתב ידו")).toBe(true);
    expect(badgeSupported("GLOSSES", "ובו בכתב ידו שתי הגהות")).toBe(true);
    expect(badgeSupported("GLOSSES", "אין בו הגהות בכתב יד")).toBe(false);
    expect(badgeSupported("GLOSSES", "עשרות רבות של הגהות, ביאורים ומראי מקומות שנכתבו בצפיפות בשוליים")).toBe(true);
    expect(badgeSupported("GLOSSES", "בדף לג הגהה ארוכה באותו כת\"י")).toBe(true);
    expect(badgeSupported("GLOSSES", "אמרות טהורות - חתימה והגהה.")).toBe(true);
    // proofreading mistakes and a printed commentary are not handwriting
    expect(badgeSupported("GLOSSES", "רצופת שיבושי דפוס וטעויות הגהה בולטות")).toBe(false);
    expect(badgeSupported("GLOSSES", "ההגהות שבספרי לבושי שרד שנדפסו במוהילב")).toBe(false);
    // the place and year are written once on the English side
    expect(englishLines("Jerusalem, 1945", "Jerusalem", "Jerusalem 1945")).toEqual({ sub: null, year: "Jerusalem 1945" });
    expect(englishLines("Piotrków, 1905", "Piotrków", "Piotrków")).toEqual({ sub: null, year: "Piotrków 1905" });
    expect(englishLines("Adar 5708 [1948]", null, "1948")).toEqual({ sub: "Adar 5708 [1948]", year: "" });
    expect(englishLines("First Edition", "Munkacs", "Munkacs 1896")).toEqual({ sub: "First Edition", year: "Munkacs 1896" });
    // the cover of such a copy always carries the badge; a printed commentary never gets one
    expect(withGlossBadge(emptyCopy("מדרש רבה"), "עם עשרות הגהות בכתב ידו").badges).toEqual(["GLOSSES"]);
    expect(withGlossBadge(emptyCopy("מדרש רבה"), "עם הגהות הגאון").badges).toEqual([]);
  });
});

describe("shortened quotes and plain captions", () => {
  const text = { headline: "אגרת מוסר", description: "ספר 'אגרת מוסר' מהרב שלמה לתלמידו. פיעטרקוב, תרע\"ב. הגהות בכתב היד." };

  it("accepts a quote shortened with dots only when every piece is in the text", () => {
    const v = verifyCopy({ ...emptyCopy("אגרת מוסר"), points: [{ he: "אגרת מוסר · פיעטרקוב תרע\"ב", quote: "'אגרת מוסר'... פיעטרקוב, תרע\"ב" }, { he: "אגרת מוסר · פיעטרקוב", quote: "'אגרת מוסר'... ווילנא" }] }, text);
    expect(v.copy.points).toHaveLength(1);
  });

  it("keeps the plain name of what a close-up shows", () => {
    const v = verifyCopy({ ...emptyCopy("אגרת מוסר"), captions: { x: { he: "הגהה בכתב יד", en: null, quote: null }, y: { he: "חותמת רבי פלוני", en: null, quote: null } } }, text);
    expect(Object.keys(v.copy.captions)).toEqual(["x"]);
  });
});

describe("a tilted title page", () => {
  it("is laid straight: only the page remains", async () => {
    // a red page turned by 8 degrees on a blue table
    const page = await sharp({ create: { width: 300, height: 400, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).png().toBuffer();
    const turned = await sharp(page).rotate(8, { background: { r: 0, g: 0, b: 255, alpha: 1 } }).png().toBuffer();
    const m = await sharp(turned).metadata();
    const rad = (8 * Math.PI) / 180;
    const corner = (x: number, y: number) => [(m.width! / 2 + x * Math.cos(rad) - y * Math.sin(rad)) / m.width!, (m.height! / 2 + x * Math.sin(rad) + y * Math.cos(rad)) / m.height!] as [number, number];
    const quad = validQuad([corner(-148, -198), corner(148, -198), corner(148, 198), corner(-148, 198)])!;
    const { data, info } = await sharp(await straightenPage(turned, quad, 0)).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([296, 396]);
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 2]! > 150) blue++;
    expect(blue / (info.width * info.height)).toBeLessThan(0.01);
  });

  it("refuses corners that are crossed, outside the photo or tiny", () => {
    expect(validQuad([[0.1, 0.1], [0.5, 0.5], [0.5, 0.1], [0.1, 0.5]])).toBeNull();
    // seen on a real book: the top-right corner marked three quarters of the way down cut the title off diagonally
    expect(validQuad([[0.034, 0.146], [0.486, 0.757], [0.482, 0.96], [0.034, 0.971]])).toBeNull();
    // a page that merely lies tilted, or is wider at the near edge, stays
    expect(validQuad([[0.14, 0.05], [0.52, 0.09], [0.47, 0.93], [0.09, 0.89]])).not.toBeNull();
    expect(validQuad([[0.15, 0.1], [0.49, 0.1], [0.52, 0.92], [0.11, 0.92]])).not.toBeNull();
    expect(validQuad([[0.1, 0.1], [1.4, 0.1], [0.9, 0.9], [0.1, 0.9]])).toBeNull();
    expect(validQuad([[0.1, 0.1], [0.12, 0.1], [0.12, 0.12], [0.1, 0.12]])).toBeNull();
  });
});

describe("corners that are not a page shape", () => {
  it("keeps a rectangle as it is and holds every corner when one was put inside the page", () => {
    const page: [number, number][] = [[10, 10], [110, 10], [110, 210], [10, 210]];
    expect(squareUp(page)).toEqual(page);
    const off: [number, number][] = [[40, 10], [110, 10], [110, 210], [10, 210]];
    const held = squareUp(off);
    for (const [x, y] of off) {
      expect(x).toBeGreaterThanOrEqual(Math.min(...held.map((c) => c[0])) - 0.01);
      expect(y).toBeLessThanOrEqual(Math.max(...held.map((c) => c[1])) + 0.01);
    }
    expect(Math.min(...held.map((c) => c[0]))).toBeLessThan(15);
  });
});

describe("the art director: how many pictures, which, and how", () => {
  const photos: PlanPicture[] = [1, 2, 3, 4, 5].map((n) => ({ ref: `a:${id(n)}`, role: n === 1 ? "title_page" : "inner_page", isCrop: false }));
  const ref = (n: number) => `a:${id(n)}`;
  const box = { x: 0.1, y: 0.1, w: 0.6, h: 0.8 };
  const copy = emptyCopy("ספר");
  const brief = {
    main: [ref(1), ref(2)],
    magnify: [],
    boxes: { [ref(1)]: box },
    arrangement: "behind",
    tilts: { [ref(2)]: 40 },
    alternatives: [
      { main: [ref(1), ref(3), ref(4), ref(5)], boxes: { [ref(1)]: box }, arrangement: "spreadFan" },
      { main: [ref(1)], boxes: { [ref(1)]: box }, arrangement: "hero" },
    ],
  };

  it("the plan takes the number, cuts, arrangement and lean as chosen, with the other compositions kept", () => {
    const p = makePlan(photos, brief, copy, { seedKey: "k" });
    expect(planSchema.parse(p)).toEqual(p);
    expect(p.images.map((i) => i.ref)).toEqual([ref(1), ref(2)]);
    expect(p.arrangement).toBe("behind");
    expect(p.images[0]!.box).toEqual(box);
    expect(p.images[1]!.rot).toBe(12); // a wild lean is held back
    expect(p.alternatives.map((a) => [a.arrangement, a.images.length])).toEqual([["spreadFan", 4], ["hero", 1]]);
    // a plan stored before the alternatives existed is still read
    const { alternatives: _gone, ...old } = p;
    expect(planSchema.parse(old).alternatives).toEqual([]);
  });

  it("another variation changes the number of pictures, goes round, and never loses a cut", () => {
    let p = makePlan(photos, brief, copy, { seedKey: "k" });
    const counts = [p.images.length];
    for (let i = 1; i <= 3; i++) {
      p = makePlan(photos, variationBrief(p, false), copy, { seedKey: "k", shuffle: i, history: [p] });
      counts.push(p.images.length);
      expect(p.images[0]!.box).toEqual(box);
      expect(arrangementFits(p.arrangement, p.images.length)).toBe(true);
    }
    expect(counts).toEqual([2, 4, 1, 2]);
    // another family or palette: the same pictures
    const kept = makePlan(photos, variationBrief(p, true), copy, { seedKey: "k", shuffle: 9, history: [p], force: { family: "dark" } });
    expect(kept.images.map((i) => [i.ref, i.box])).toEqual(p.images.map((i) => [i.ref, i.box]));
    expect(kept.arrangement).toBe(p.arrangement);
    expect(kept.alternatives).toHaveLength(2);
  });

  it("every arrangement has a place on the page for each of its pictures", () => {
    const pic: EmbeddedPicture = { uri: "data:image/png;base64,AAAA", width: 100, height: 150, paper: "#eeddcc", isCrop: false };
    for (let count = 1; count <= 5; count++)
      for (const arrangement of [...ARRANGEMENTS[count]!, ...PAGE_ARRANGEMENTS[count]!]) {
        const p = makePlan(photos, { main: photos.slice(0, count).map((x) => x.ref), magnify: [], arrangement }, copy, { seedKey: "k" });
        expect(p.arrangement).toBe(arrangement);
        const html = buildHtml({ plan: p, copy, pictures: new Map(photos.map((x) => [x.ref, pic])), branding: { houseName: "x", marks: null, lotNumber: null }, fontsCss: "" });
        const places = [...html.matchAll(/class="pic"[^>]*style="(left:[^;]+;top:[^;]+);/g)].map((m) => m[1]);
        expect(places).toHaveLength(count);
        expect(new Set(places).size, `${arrangement} lays ${count} pictures one exactly on another`).toBe(count);
      }
  });

  it("the director's answer is held to this book's photos", () => {
    const images = [
      { id: "img-01", assetId: id(1), zoomBox: null },
      { id: "img-02", assetId: id(2), zoomBox: null },
      { id: "img-02-top", assetId: id(2), zoomBox: { x: 0, y: 0, w: 1, h: 0.55 } },
    ];
    const view = (imageId: string, show: "whole" | "title_page" | "detail", at: [number, number, number, number] | null = null) => ({ imageId, show, x: at?.[0] ?? null, y: at?.[1] ?? null, w: at?.[2] ?? null, h: at?.[3] ?? null, tilt: null });
    const g = guardDirected(
      {
        gallery: [{ imageId: "img-02-top", why: "שער" }, { imageId: "img-02", why: "שוב" }, { imageId: "img-99", why: null }],
        covers: [
          { pictures: [view("img-01", "title_page"), view("img-02-top", "detail", [0.1, 0.2, 0.8, 0.6]), view("img-99", "whole"), view("img-01", "whole")], arrangement: "fan", why: null },
          { pictures: [view("img-02", "detail", [0.4, 0.4, 0.05, 0.05])], arrangement: "hero", why: null },
          { pictures: [view("img-99", "whole")], arrangement: "hero", why: null },
        ],
      },
      images,
      [{ assetId: id(1), box, work: null }],
    );
    expect(g.gallery.map((x) => x.assetId)).toEqual([id(2)]);
    expect(g.covers).toHaveLength(2);
    expect(g.covers[0]!.pictures.map((p) => p.assetId)).toEqual([id(1), id(2)]);
    expect(g.covers[0]!.pictures[0]!.box).toEqual(box);
    expect(g.covers[0]!.pictures[1]!.box!.h).toBeCloseTo(0.33); // a cut on an enlarged half, brought back to the photo
    expect(g.covers[0]!.arrangement).toBeNull(); // "fan" is for three
    expect(g.covers[1]!.pictures[0]!.box).toBeNull(); // too small a cut: the whole photo
    // asked for whole: beside a blank page the title page is cut anyway; beside a page worth seeing it stays whole
    for (const [facing, cut] of [["blank", box], ["content", null], ["none", null]] as const) {
      const whole = guardDirected({ gallery: [], covers: [{ pictures: [view("img-01", "whole")], arrangement: "hero", why: null }] }, images, [{ assetId: id(1), box, work: null, facing }]);
      expect(whole.covers[0]!.pictures[0]!.box).toEqual(cut);
    }
    expect(compositionsOf(g, new Set([ref(2)]))).toMatchObject({ main: [ref(2)], alternatives: [{ main: [ref(2)] }] });
    expect(compositionsOf({ covers: [] }, new Set())).toBeNull();
  });
});
