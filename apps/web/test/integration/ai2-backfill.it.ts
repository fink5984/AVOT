/* Completing an older (pre AI 2.0), approved book: only what is missing, never the published text. */
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { storage } from "@/server/storage";
import { requestAnalysis, runAnalysis } from "@/server/services/ai-analysis";
import { approveReview } from "@/server/services/item-review";
import { backfillItem, LimitReached, planItem, selectItems, type Meter } from "@/server/services/ai-backfill";
import { runCompletionJob } from "@/server/services/approval-completion";
import { requestFinalize } from "@/server/services/finalize-request";
import { effectiveLotGallery, getItemGallery } from "@/server/services/gallery";
import { itemCategories } from "@/server/services/categories";
import { itemCrops, makeCrop } from "@/server/services/crops";
import { chooseCloseups } from "@/server/services/closeups";
import { getAiSettings } from "@/server/ai/settings";
import { findDesign } from "@/server/services/designs";
import { createCatalog } from "@/server/services/catalogs";
import { assignToCatalog } from "@/server/services/assignments";
import { setProviderOverride } from "@/server/ai/providers";
import { setWebSearchOverride } from "@/server/ai/research-providers";
import { ProviderError, type AiProvider, type ProviderRequest, type ProviderResponse } from "@/server/ai/providers/types";
import { AI_FIELD_NAMES } from "@/server/ai/schema";
import { closeRenderer } from "@/server/design/render";
import { createPhotographedBook, dropStandInPhoto, hasDb, makeOrg } from "./helpers";

class Fake implements AiProvider {
  /** the answer about which close-up the catalog text presents as of interest */
  pick: unknown = null;
  readonly name = "openai" as const;
  readonly model = "gpt-5.4-mini";
  requests: ProviderRequest[] = [];
  async generate(req: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(req);
    let body: unknown;
    if (req.schemaName === "item_analysis")
      body = {
        itemType: { value: "BOOK", confidence: "high", note: null },
        identification: { summary: "ספר", existingTitleCheck: "matches", conflicts: [] },
        fields: Object.fromEntries(AI_FIELD_NAMES.map((k) => [k, { status: "unknown", value: null, confidence: null, source: null, imageIds: [], note: null }])),
        findings: [{ kind: "stamp", imageIds: ["img-02"], transcription: "חותמת", reading: "probable", attribution: null, attributionBasis: null, significance: null }],
        catalog: { headline: "ספר מעשה רוקח", description: "ספר מעשה רוקח. עם חותמת בעלים.", boldPhrases: [], confidence: "medium" },
        imagesReviewed: [{ imageId: "img-01", shows: "כריכה", usable: true }, { imageId: "img-02", shows: "שער", usable: true }],
        requiresReview: [],
        warnings: [],
      };
    else if (req.schemaName === "backfill_categories") body = { primary: "קבלה", secondary: [], attributes: ["חותמת בעלות"], confidence: "high" };
    else if (req.schemaName === "backfill_locate") body = { regions: [{ imageId: "img-02", finding: "f1", kind: "stamp", x: 0.2, y: 0.6, w: 0.4, h: 0.2, caption: "חותמת", confidence: "high" }] };
    // the bigger cut is a slip someone left in the book, the other one is written on the leaf itself
    else if (req.schemaName === "cover_gloss_judge") body = { candidates: [{ id: "g1", what: "loose_note", legible: 9 }, { id: "g2", what: "gloss", legible: 6 }], best: ["g1", "g2"] };
    else if (req.schemaName === "cover_closeups") body = { closeups: req.images.map((i) => ({ imageId: i.id, content: "stamp", complete: true })) };
    else if (req.schemaName === "cover_closeup_pick" && this.pick) body = this.pick;
    else throw new ProviderError("bad_request", `unexpected ${req.schemaName}`);
    return { text: JSON.stringify(body), usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50, reasoningTokens: 0, extraReasoningTokens: 0 }, model: this.model, requestId: null, finish: "completed" };
  }
}

describe.skipIf(!hasDb)("AI 2.0 backfill", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  const fake = new Fake();
  const saved = { ...process.env };
  let itemId = "";

  beforeAll(async () => {
    process.env.OPENAI_API_KEY = "sk-it-not-used";
    process.env.BOOK_AI_PROVIDER = "openai";
    process.env.BOOK_AI_PIPELINE = "1"; // the book is analysed the old way
    ctx = await makeOrg("backfill");
    setProviderOverride(fake);
    setWebSearchOverride(async () => ({ text: JSON.stringify({ sources: [], summary: "", contradictions: [], requiresVerification: [], inaccessible: [], comparables: [], notes: [] }), citations: [], searched: [], searches: 1, hostOnly: false, usage: null, model: fake.model, requestId: null }));
    const { item } = await createPhotographedBook(ctx.editor, { title: "מעשה רוקח" });
    await dropStandInPhoto(item.id);
    itemId = item.id;
    for (const [i, category] of (["COVER", "TITLE_PAGE", "INTERIOR"] as const).entries()) {
      const key = `orgs/${ctx.org.id}/it-backfill/${item.id}/${i}.jpg`;
      const jpg = await sharp({ create: { width: 1000, height: 1400, channels: 3, background: { r: 215, g: 200, b: 170 } } }).jpeg().toBuffer();
      await storage().putBuffer(key, jpg, "image/jpeg");
      await db.photoAsset.create({ data: { organizationId: ctx.org.id, inventoryItemId: item.id, category, captureId: randomUUID(), source: "SIMULATOR", sequence: i + 1, sortOrder: i + 1, capturedAt: new Date(), files: { create: [{ role: "PRIMARY", originalFilename: "a.jpg", mimeType: "image/jpeg", extension: "jpg", sizeBytes: jpg.length, sha256: "0".repeat(64), storageKey: key, uploadStatus: "VERIFIED" }] } } });
    }
    const r = await requestAnalysis(ctx.editor, item.id, { requestKey: randomUUID() });
    await runAnalysis(r.runId);
    const v = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    await approveReview(ctx.admin, item.id, { detailsVersion: v.detailsVersion });
    delete process.env.BOOK_AI_PIPELINE;
    fake.requests = [];
  }, 120_000);
  afterAll(async () => {
    setProviderOverride(null);
    setWebSearchOverride(null);
    await closeRenderer();
    process.env = saved;
  });

  it("approving an old book asks for its completion once; the plan (dry run) writes and sends nothing", async () => {
    const asked = await db.job.findMany({ where: { type: "CATALOG_FINALIZE", payload: { path: ["itemId"], equals: itemId } } });
    expect(asked.map((j) => (j.payload as { mode?: string }).mode)).toEqual(["complete"]);
    expect(await selectItems(ctx.org.id, { status: "approved" })).toContain(itemId);
    const before = await db.itemAiState.findUnique({ where: { inventoryItemId: itemId } });
    const plan = await planItem(ctx.org.id, itemId);
    expect(Object.fromEntries(plan.capabilities.map((c) => [c.capability, `${c.state}/${c.method}`]))).toEqual({ categories: "missing/ai", valuation: "missing/ai", gallery: "missing/derived", crops: "missing/ai", design: "missing/ai", finalize: "impossible/none" });
    expect(fake.requests).toHaveLength(0);
    expect(await db.itemAiState.findUnique({ where: { inventoryItemId: itemId } })).toEqual(before);
    expect(await db.itemCategory.count({ where: { inventoryItemId: itemId } })).toBe(0);
  });

  it("the completion at approval: everything newer books have, the text and fields untouched, and only once", async () => {
    const { item } = await createPhotographedBook(ctx.editor, { title: "ספר ישן שני" });
    await dropStandInPhoto(item.id);
    for (const [i, category] of (["COVER", "TITLE_PAGE", "INTERIOR"] as const).entries()) {
      const key = `orgs/${ctx.org.id}/it-backfill/${item.id}/${i}.jpg`;
      const jpg = await sharp({ create: { width: 1000, height: 1400, channels: 3, background: { r: 215, g: 200, b: 170 } } }).jpeg().toBuffer();
      await storage().putBuffer(key, jpg, "image/jpeg");
      await db.photoAsset.create({ data: { organizationId: ctx.org.id, inventoryItemId: item.id, category, captureId: randomUUID(), source: "SIMULATOR", sequence: i + 1, sortOrder: i + 1, capturedAt: new Date(), files: { create: [{ role: "PRIMARY", originalFilename: "a.jpg", mimeType: "image/jpeg", extension: "jpg", sizeBytes: jpg.length, sha256: "0".repeat(64), storageKey: key, uploadStatus: "VERIFIED" }] } } });
    }
    process.env.BOOK_AI_PIPELINE = "1";
    const r = await requestAnalysis(ctx.editor, item.id, { requestKey: randomUUID() });
    await runAnalysis(r.runId);
    delete process.env.BOOK_AI_PIPELINE;
    const v = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    await approveReview(ctx.admin, item.id, { detailsVersion: v.detailsVersion });
    const before = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    const job = await db.job.findFirstOrThrow({ where: { type: "CATALOG_FINALIZE", payload: { path: ["itemId"], equals: item.id } } });
    await runCompletionJob(job);

    expect((await itemCategories(item.id)).primary?.name).toBe("קבלה");
    expect((await getItemGallery(ctx.org.id, item.id)).pictures.some((p) => p.selected)).toBe(true);
    const design = (await findDesign(ctx.org.id, item.id, null))!;
    expect(design).toMatchObject({ status: "PENDING" });
    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    for (const k of ["title", "author", "printYear", "catalogHeadline", "catalogDescription", "reviewStatus", "detailsVersion"] as const) expect(after[k]).toEqual(before[k]);
    expect((await db.itemAiState.findUniqueOrThrow({ where: { inventoryItemId: item.id } })).finalizedAt).not.toBeNull();

    // the next approval is an ordinary one: nothing is completed or chosen again
    await db.job.updateMany({ where: { type: "CATALOG_FINALIZE", payload: { path: ["itemId"], equals: item.id } }, data: { status: "SUCCEEDED" } });
    await requestFinalize(ctx.org.id, item.id, "re-approval", ctx.admin.userId);
    const next = await db.job.findFirstOrThrow({ where: { type: "CATALOG_FINALIZE", status: "QUEUED", payload: { path: ["itemId"], equals: item.id } } });
    expect((next.payload as { mode?: string }).mode).toBeUndefined();
    fake.requests = [];
  }, 180_000);

  it("a call limit stops before spending", async () => {
    const plan = await planItem(ctx.org.id, itemId, ["categories"]);
    await expect(backfillItem(ctx.org.id, plan, { costUsd: 0, calls: 3 }, { maxCalls: 3, maxCostUsd: null })).rejects.toBeInstanceOf(LimitReached);
    expect(fake.requests).toHaveLength(0);
  });

  it("apply: fills what is missing; the text, approval and price are unchanged, the chosen pictures are in force", async () => {
    const before = await db.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
    const catalog = await createCatalog(ctx.admin, { auctionHouseId: ctx.house.id, number: `B${Date.now() % 100000}`, name: "ישן" });
    const lot = await assignToCatalog(ctx.admin, itemId, { catalogId: catalog.id });
    const publishedBefore = await effectiveLotGallery(lot.id);
    const meter: Meter = { costUsd: 0, calls: 0 };
    const results = await backfillItem(ctx.org.id, await planItem(ctx.org.id, itemId), meter, { maxCalls: 20, maxCostUsd: 5 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    // no whole-book analysis: only focused calls, and images only for the finding's photo
    expect(fake.requests.map((r) => r.schemaName).filter((n) => n !== "cover_corners" && !n.startsWith("cover_closeup"))).toEqual(["backfill_categories", "backfill_locate", "cover_director", "catalog_finalize"]);
    // the cover texts are written from the catalog text alone: no photo is sent for them
    expect(fake.requests.find((r) => r.schemaName === "catalog_finalize")!.images).toEqual([]);
    expect(new Set(fake.requests[1]!.images.map((i) => i.id.replace(/-(top|bottom)$/, "")))).toEqual(new Set(["img-02"]));

    expect((await itemCategories(itemId)).primary?.name).toBe("קבלה");
    expect((await itemCrops(ctx.org.id, itemId)).map((c) => c.kind)).toEqual(["stamp"]);
    const gallery = await getItemGallery(ctx.org.id, itemId);
    expect(gallery.hasRecommendation).toBe(true);
    // no approval step: what was chosen is the catalog gallery, for the lot too
    expect(gallery.pictures.some((p) => p.selected)).toBe(true);
    expect(publishedBefore.source).toBe("all");
    expect((await effectiveLotGallery(lot.id)).source).toBe("book");
    const valuation = await db.itemValuation.findFirstOrThrow({ where: { inventoryItemId: itemId } });
    expect(valuation).toMatchObject({ status: "INSUFFICIENT", source: "BACKFILL", low: null, opening: null });
    const design = (await findDesign(ctx.org.id, itemId, null))!;
    expect(design).toMatchObject({ status: "PREVIEW", finalKey: null });

    const after = await db.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
    for (const k of ["title", "catalogHeadline", "catalogDescription", "reviewStatus", "detailsVersion", "approvedVersion"] as const) expect(after[k]).toEqual(before[k]);
    expect((await db.lot.findUniqueOrThrow({ where: { id: lot.id } })).startingPrice).toBeNull();

    // a second run finds nothing to do
    const again = await planItem(ctx.org.id, itemId, ["categories", "gallery", "crops", "design", "valuation"]);
    expect(again.capabilities.every((c) => c.method === "none")).toBe(true);
  }, 120_000);

  it("a gloss is judged with its page: a slip left in the book is not kept and never goes on the cover", async () => {
    const photo = await db.photoAsset.findFirstOrThrow({ where: { inventoryItemId: itemId, category: "INTERIOR", deletedAt: null } });
    const cut = (box: { x: number; y: number; w: number; h: number }) => makeCrop({ organizationId: ctx.org.id, itemId, assetId: photo.id, sourceKind: "original", box, kind: "gloss", forGallery: true, forDesign: true, source: "AI" });
    const slip = await cut({ x: 0.05, y: 0.05, w: 0.8, h: 0.4 });
    const real = await cut({ x: 0.1, y: 0.7, w: 0.5, h: 0.15 });
    fake.requests = [];
    const out = await chooseCloseups(ctx.org.id, itemId, await getAiSettings(ctx.org.id), { finds: [], glossy: true, pictures: 1, category: "backfill" });
    expect(out.magnify[0]?.ref).toBe(`c:${real.id}`);
    expect((await db.itemCrop.findUniqueOrThrow({ where: { id: slip.id } })).removedAt).not.toBeNull();
    const judged = fake.requests.find((r) => r.schemaName === "cover_gloss_judge")!;
    // each candidate is sent twice: the cut, and the whole photo with the cut marked on it
    expect(judged.images.map((i) => i.id)).toEqual(["g1", "g1-page", "g2", "g2-page"]);
    // a real level gloss was there: nothing more is searched for
    expect(fake.requests.map((r) => r.schemaName)).not.toContain("cover_glosses");
  }, 60_000);

  it("only a detail the catalog text presents as of interest is magnified - the stamp it is about, not just any stamp", async () => {
    await db.itemCrop.updateMany({ where: { inventoryItemId: itemId }, data: { removedAt: new Date() } });
    await db.inventoryItem.update({ where: { id: itemId }, data: { catalogHeadline: "עותק הגאון רבי חיים ברים", catalogDescription: "מספרייתו של רבי חיים ברים, הנושא את חותמותיו. מופיעה גם חותמת רובינשטיין." } });
    const photo = await db.photoAsset.findFirstOrThrow({ where: { inventoryItemId: itemId, category: "TITLE_PAGE", deletedAt: null } });
    const cut = (box: { x: number; y: number; w: number; h: number }) => makeCrop({ organizationId: ctx.org.id, itemId, assetId: photo.id, sourceKind: "original", box, kind: "stamp", forGallery: true, forDesign: true, source: "AI" });
    // the bigger one comes first by size alone: it is the stamp the text only mentions
    const other = await cut({ x: 0.1, y: 0.1, w: 0.7, h: 0.3 });
    const owner = await cut({ x: 0.1, y: 0.6, w: 0.4, h: 0.2 });
    const settings = await getAiSettings(ctx.org.id);
    const choose = () => chooseCloseups(ctx.org.id, itemId, settings, { finds: [], glossy: false, pictures: 1, category: "backfill" });

    fake.pick = { items: [{ id: "c1", reads: "רובינשטיין", interest: "listed", quote: "חותמת רובינשטיין" }, { id: "c2", reads: "ח. ברים", interest: "headline", quote: "הגאון רבי חיים ברים" }], best: ["c2", "c1"] };
    fake.requests = [];
    expect((await choose()).magnify.map((m) => m.ref)).toEqual([`c:${owner.id}`]);
    const asked = fake.requests.find((r) => r.schemaName === "cover_closeup_pick")!;
    expect(asked.userText).toContain("רבי חיים ברים");
    expect(asked.images).toHaveLength(2);

    // said to be of interest with words the text does not have, or only mentioned: nothing is magnified
    fake.pick = { items: [{ id: "c1", reads: "?", interest: "notable", quote: "חתימת הרמב\"ם" }, { id: "c2", reads: "?", interest: "listed", quote: "חותמותיו" }], best: ["c1", "c2"] };
    expect(await choose()).toMatchObject({ magnify: [], judged: true });
    // the question could not be asked: nothing goes on the cover, and the caller is told
    fake.pick = null;
    expect(await choose()).toMatchObject({ magnify: [], judged: false });
    expect(await db.itemCrop.count({ where: { id: { in: [other.id, owner.id] }, removedAt: null } })).toBe(2);
  }, 60_000);
});
