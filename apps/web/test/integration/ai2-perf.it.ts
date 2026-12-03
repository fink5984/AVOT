/*
 * Measurements (not assertions of speed): run explicitly with AI2_PERF=1 on a test database. The model is a fake that
 * answers at once, so the numbers are the SYSTEM's own time; provider time is measured by the live check.
 *   $env:AI2_PERF="1"; npx vitest run -c vitest.integration.config.ts ai2-perf
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { storage } from "@/server/storage";
import { batchImages, prepareImages } from "@/server/ai/images";
import { budgetsFor, capabilitiesFor, imageTokens } from "@/server/ai/capabilities";
import { aiConfig } from "@/server/ai/config";
import { requestAnalysis, runAnalysis } from "@/server/services/ai-analysis";
import { requestRewrite } from "@/server/services/ai-rewrite";
import { setProviderOverride } from "@/server/ai/providers";
import { setWebSearchOverride } from "@/server/ai/research-providers";
import type { AiProvider, ProviderRequest, ProviderResponse } from "@/server/ai/providers/types";
import { AI_FIELD_NAMES } from "@/server/ai/schema";
import { tick } from "@/server/jobs/worker";
import { brandMarks, closeRenderer, renderCover } from "@/server/design/render";
import { makePlan } from "@/server/design/plan";
import { emptyCopy } from "@/server/design/types";
import { createPhotographedBook, dropStandInPhoto, hasDb, makeOrg } from "./helpers";

const answer = () => ({
  itemType: { value: "MANUSCRIPT", confidence: "high", note: null },
  identification: { summary: "פריט", existingTitleCheck: "matches", conflicts: [] },
  fields: Object.fromEntries(AI_FIELD_NAMES.map((k) => [k, { status: "unknown", value: null, confidence: null, source: null, imageIds: [], note: null }])),
  findings: [],
  catalog: { headline: "פריט", description: "פריט.", boldPhrases: [], confidence: "low" },
  imagesReviewed: [],
  requiresReview: [],
  warnings: [],
});

class Quick implements AiProvider {
  readonly name = "openai" as const;
  readonly model = "gpt-5.4-mini";
  requests: ProviderRequest[] = [];
  delayMs = 0;
  async generate(req: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(req);
    await new Promise((r) => setTimeout(r, this.delayMs));
    const body = req.schemaName === "catalog_patch" ? { ops: [{ field: "bibliographicNotes", op: "add", target: null, anchor: null, content: "תוספת.", boldPhrases: [], reason: null }] } : req.schemaName === "item_observations" ? { images: [], summary: "" } : answer();
    return { text: JSON.stringify(body), usage: null, model: this.model, requestId: null, finish: "completed" };
  }
}

const mb = (n: number) => Math.round(n / 1024 / 1024);
const say = (line: string) => process.stdout.write(`PERF ${line}\n`);

/** total working set of the headless browser processes (Windows) */
function chromiumMb(): number {
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", "(Get-Process chrome-headless-shell,chrome -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*ms-playwright*' } | Measure-Object WorkingSet64 -Sum).Sum"], { encoding: "utf8" });
    return mb(Number(out.trim()) || 0);
  } catch {
    return 0;
  }
}

describe.skipIf(!hasDb || !process.env.AI2_PERF)("AI 2.0 measurements", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  const fake = new Quick();
  const saved = { ...process.env };
  let photoBytes: Buffer;

  beforeAll(async () => {
    process.env.OPENAI_API_KEY = "sk-it-not-used";
    process.env.BOOK_AI_PROVIDER = "openai";
    delete process.env.BOOK_AI_PIPELINE;
    ctx = await makeOrg("perf");
    setProviderOverride(fake);
    setWebSearchOverride(async () => ({ text: JSON.stringify({ sources: [], summary: "", contradictions: [], requiresVerification: [], inaccessible: [], comparables: [], notes: [] }), citations: [], searched: [], searches: 0, hostOnly: false, usage: null, model: fake.model, requestId: null }));
    // a 12 MP page photo with paper grain, so files have a realistic size
    const w = 3000;
    const h = 4000;
    const noise = Buffer.alloc(w * h * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = 180 + ((i * 2654435761) >>> 27);
    photoBytes = await sharp(noise, { raw: { width: w, height: h, channels: 3 } })
      .composite([{ input: Buffer.from(`<svg width="${w}" height="${h}"><g font-size="70" fill="#222">${Array.from({ length: 40 }, (_, i) => `<text x="250" y="${300 + i * 90}">אבגדהוזחטיכלמנסעפצקרשת אבגדהוזחטיכלמנסעפצקרשת</text>`).join("")}</g></svg>`) }])
      .jpeg({ quality: 90 })
      .toBuffer();
    say(`one test photo: ${w}x${h}, ${mb(photoBytes.length * 10) / 10} MB`);
  }, 120_000);
  afterAll(async () => {
    setProviderOverride(null);
    setWebSearchOverride(null);
    await closeRenderer();
    process.env = saved;
  });

  async function book(photos: number) {
    const { item } = await createPhotographedBook(ctx.editor, { title: `מדידה ${photos} ${randomUUID().slice(0, 4)}` });
    await dropStandInPhoto(item.id);
    const key = `orgs/${ctx.org.id}/it-perf/${item.id}.jpg`;
    await storage().putBuffer(key, photoBytes, "image/jpeg");
    for (let i = 1; i <= photos; i++) {
      await db.photoAsset.create({ data: { organizationId: ctx.org.id, inventoryItemId: item.id, category: i === 1 ? "COVER" : i <= 3 ? "TITLE_PAGE" : "INTERIOR", captureId: randomUUID(), source: "SIMULATOR", sequence: i, sortOrder: i, capturedAt: new Date(), files: { create: [{ role: "PRIMARY", originalFilename: `${i}.jpg`, mimeType: "image/jpeg", extension: "jpg", sizeBytes: photoBytes.length, sha256: "0".repeat(64), storageKey: `${key}`.replace(".jpg", `-${i}.jpg`), uploadStatus: "VERIFIED" }] } } });
      await storage().putBuffer(key.replace(".jpg", `-${i}.jpg`), photoBytes, "image/jpeg");
    }
    return item;
  }

  it("10, 30 and 50 photos: requests under the old limits and under the model's limits", async () => {
    const cfg = aiConfig();
    for (const n of [10, 30, 50]) {
      const item = await book(n);
      let peak = process.memoryUsage().rss;
      const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 100);
      const started = Date.now();
      const prepared = await prepareImages(ctx.org.id, item.id, cfg);
      const prepMs = Date.now() - started;
      clearInterval(sampler);
      const bytes = prepared.images.reduce((s, i) => s + i.data.length, 0);
      const before = batchImages(prepared.images, 16, 14 * 1024 * 1024);
      for (const [provider, model] of [["gemini", "gemini-3-flash-preview"], ["openai", "gpt-5.4-mini"]] as const) {
        const b = budgetsFor(capabilitiesFor(provider, model));
        const tokens = prepared.images.reduce((s, i) => s + imageTokens(provider, i, "original"), 0);
        const after = batchImages(prepared.images, b.maxImages, b.filesApi ? b.maxRequestBytes : b.inlineBytes, { max: b.maxInputTokens - 40_000, of: (i) => imageTokens(provider, i, "original") });
        say(`${n} photos ${provider}: ${prepared.images.length} images sent (incl. zooms), ${mb(bytes)} MB, ~${tokens} image tokens | requests before ${before.length} -> now ${after.length}${provider === "gemini" && (bytes * 4) / 3 > b.inlineBytes ? " (via Files API)" : ""}`);
        expect(after.flat()).toHaveLength(prepared.images.length);
      }
      // the whole run with a model that answers at once = the system's own time
      fake.requests = [];
      const r = await requestAnalysis(ctx.editor, item.id, { requestKey: randomUUID() });
      const t0 = Date.now();
      await runAnalysis(r.runId);
      const run = await db.inventoryAnalysis.findUniqueOrThrow({ where: { id: r.runId } });
      expect(run.status).toBe("COMPLETED");
      say(`${n} photos: preparation ${prepMs} ms, peak node RSS ${mb(peak)} MB, whole run without model time ${Date.now() - t0} ms, provider requests ${fake.requests.length}`);
    }
  }, 600_000);

  it("six editors ask for fixes while four analyses run", async () => {
    await db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "CANCELLED" } });
    const books = [];
    for (let i = 0; i < 6; i++) {
      const b = await book(1);
      const first = await requestAnalysis(ctx.editor, b.id, { requestKey: randomUUID() });
      await runAnalysis(first.runId);
      books.push(b);
    }
    await db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "CANCELLED" } });
    const queued = [];
    for (let i = 0; i < 4; i++) queued.push(await book(3));
    fake.delayMs = 3000;
    for (const q of queued) await requestAnalysis(ctx.editor, q.id, { requestKey: randomUUID() });
    await tick("perf");
    const started = Date.now();
    const fixes = [];
    for (const b of books) fixes.push(await requestRewrite(ctx.editor, b.id, { mode: "patch", additions: "פרט" }));
    const done: number[] = [];
    const seen = new Set<string>();
    while (seen.size < fixes.length && Date.now() - started < 90_000) {
      await tick("perf");
      await new Promise((r) => setTimeout(r, 150));
      for (const f of fixes) {
        if (seen.has(f.runId)) continue;
        if ((await db.inventoryAnalysis.findUniqueOrThrow({ where: { id: f.runId } })).status === "COMPLETED") {
          seen.add(f.runId);
          done.push(Date.now() - started);
        }
      }
    }
    say(`6 fixes during 4 analyses (model ${fake.delayMs} ms each, 2 reserved slots): finished after ${done.join(", ")} ms`);
    expect(seen.size).toBe(6);
    fake.delayMs = 0;
  }, 300_000);

  it("memory while rendering covers in parallel", async () => {
    const pic = await sharp(photoBytes).resize({ width: 1500, height: 1500, fit: "inside" }).jpeg().toBuffer({ resolveWithObject: true });
    const refs = [1, 2, 3].map((n) => ({ ref: `a:00000000-0000-4000-8000-00000000000${n}`, role: "title_page", isCrop: false }));
    const pictures = new Map(refs.map((r) => [r.ref, { uri: `data:image/jpeg;base64,${pic.data.toString("base64")}`, width: pic.info.width, height: pic.info.height, paper: "#ddd0b0", isCrop: false }]));
    const copy = { ...emptyCopy("אמונת חכמים"), titleEn: "Emunat Chachamim" };
    const marks = await brandMarks();
    await renderCover({ plan: makePlan(refs, null, copy, { seedKey: "warm" }), copy, pictures, branding: { houseName: "אבות", marks, lotNumber: 1 } });
    let peakNode = process.memoryUsage().rss;
    let peakChrome = chromiumMb();
    const sampler = setInterval(() => (peakNode = Math.max(peakNode, process.memoryUsage().rss)), 100);
    const started = Date.now();
    const jobs = Array.from({ length: 12 }, (_, i) => renderCover({ plan: makePlan(refs, null, copy, { seedKey: `k${i}` }), copy, pictures, branding: { houseName: "אבות", marks, lotNumber: i } }));
    const mid = setTimeout(() => (peakChrome = Math.max(peakChrome, chromiumMb())), 1500);
    const out = await Promise.all(jobs);
    clearInterval(sampler);
    clearTimeout(mid);
    peakChrome = Math.max(peakChrome, chromiumMb());
    const times = out.map((o) => o.ms).sort((a, b) => a - b);
    say(`12 covers requested at once: ${Date.now() - started} ms in total, one render median ${times[6]} ms, peak node RSS ${mb(peakNode)} MB, browser processes ~${peakChrome} MB, PNG ${mb(out[0]!.png.length * 10) / 10} MB`);
    expect(out).toHaveLength(12);
  }, 300_000);
});
