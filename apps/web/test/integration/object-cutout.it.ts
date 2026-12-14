import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_PROCESSING } from "@avot/shared";
import { existsSync, readFileSync } from "node:fs";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { claimLane } from "@/server/jobs/queue";
import { runJob } from "@/server/jobs/worker";
import { keys, storage } from "@/server/storage";
import { registerCapture, uploadFileContent } from "@/server/services/captures";
import { reprocessAsset } from "@/server/services/book-processing";
import { releaseHeldPhotos } from "@/server/services/object-processing";
import { cutoutReport } from "@/server/services/cutout-report";
import { createBook, hasDb, makeOrg } from "./helpers";

/*
 * Object photos (silver, Judaica): an upload from the object screen waits for "finish item", is then cut by the real model in its own job, measured, and
 * a brush correction is made without running the model again. Needs the model file (CUTOUT_MODEL_DIR or .data/models);
 * CUTOUT_IT_PHOTO may point at a real photo, otherwise a drawn one is used.
 */
const hasModel = existsSync(`${process.env.CUTOUT_MODEL_DIR || ".data/models"}/BiRefNet-general-epoch_244.onnx`);

describe.skipIf(!hasDb || !hasModel)("object cut-out (real database, real model)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  beforeAll(async () => {
    ctx = await makeOrg("cutout");
  });

  async function photo(): Promise<Buffer> {
    if (process.env.CUTOUT_IT_PHOTO) return readFileSync(process.env.CUTOUT_IT_PHOTO);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1600"><rect width="900" height="1600" fill="#d8d8d4"/><ellipse cx="450" cy="600" rx="220" ry="260" fill="#54504a"/><rect x="420" y="840" width="60" height="420" fill="#4a463f"/><ellipse cx="450" cy="1280" rx="230" ry="60" fill="#54504a"/></svg>`;
    return sharp(Buffer.from(svg)).jpeg({ quality: 95 }).toBuffer();
  }

  async function importPhoto(itemId: string, asObject = true, given?: Buffer) {
    const bytes = given ?? (await photo());
    const meta = await sharp(bytes).metadata();
    const reg = await registerCapture(ctx.admin, {
      captureId: randomUUID(),
      inventoryItemId: itemId,
      category: "COVER",
      source: "IMPORT",
      processing: asObject ? { ...DEFAULT_PROCESSING, method: "object", rotation: 0, autoDeskew: false, marginPct: 5 } : undefined,
      capturedAt: new Date().toISOString(),
      files: [{ role: "PRIMARY", originalFilename: "a.jpg", mimeType: "image/jpeg", sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), width: meta.width, height: meta.height }],
    });
    await uploadFileContent(ctx.admin, reg.files[0]!.fileId, new Blob([new Uint8Array(bytes)]).stream() as ReadableStream<Uint8Array>);
    return { assetId: reg.assetId, width: meta.width!, height: meta.height! };
  }

  const asset = (id: string) => db.photoAsset.findUniqueOrThrow({ where: { id } });

  async function runCutJobs(assetId: string) {
    for (let i = 0; i < 200; i++) {
      for (const job of await claimLane("cutout", 1)) await runJob(job);
      const a = await asset(assetId);
      if (a.imageState === "DONE" || a.imageState === "NEEDS_REVIEW" || a.imageState === "FAILED") return a;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("the cut never finished");
  }

  it("waits for finish item, then cuts, records the run, and corrects without the model", async () => {
    const { item } = await createBook(ctx.editor, { title: "מחזיק בשמים" });
    const { assetId, width, height } = await importPhoto(item.id);

    // uploaded and nothing else: no cutting before "finish item"
    for (let i = 0; i < 40 && (await asset(assetId)).processingStatus !== "DONE"; i++) await new Promise((r) => setTimeout(r, 250));
    expect((await asset(assetId)).imageState).toBe("QUEUED");
    expect((await asset(assetId)).processing).toMatchObject({ held: true });
    expect(await db.job.count({ where: { type: "CUTOUT", payload: { path: ["assetId"], equals: assetId } } })).toBe(0);
    expect(await releaseHeldPhotos(ctx.admin, item.id)).toEqual({ released: 1 });
    expect(await releaseHeldPhotos(ctx.admin, item.id)).toEqual({ released: 0 });

    const done = await runCutJobs(assetId);
    expect(done.imageState).toBe("DONE");
    expect(done.processedKey).toBeTruthy();
    const out = await storage().getBuffer(done.processedKey!);
    const outMeta = await sharp(out).metadata();
    // cropped to the item with equal margins: never larger than the photo plus its margins, never resized
    expect(outMeta.width!).toBeLessThanOrEqual(Math.round(width * 1.25));
    expect(outMeta.height!).toBeLessThanOrEqual(Math.round(height * 1.25));
    // the corner is the white backdrop
    const corner = await sharp(out).extract({ left: 0, top: 0, width: 4, height: 4 }).raw().toBuffer();
    expect(Math.min(...corner)).toBeGreaterThan(245);
    expect((await storage().getBuffer(keys.cutout(done.organizationId, assetId))).length).toBeGreaterThan(1000);
    if (process.env.CUTOUT_IT_OUT) await sharp(out).toFile(process.env.CUTOUT_IT_OUT);

    const runs = await db.cutoutRun.findMany({ where: { assetId } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ ok: true, engine: "local" });
    expect(runs[0]!.ms).toBeGreaterThan(0);
    expect(runs[0]!.cpuMs).toBeGreaterThan(0);
    expect(runs[0]!.peakMb).toBeGreaterThan(1000);
    const report = await cutoutReport(ctx.org.id);
    expect(report.total.photos).toBe(1);
    expect(report.total.costUsd).toBeGreaterThan(0);
    console.log("run", runs[0]!.ms, "ms", runs[0]!.cpuMs, "cpu ms", runs[0]!.peakMb, "MB", "cost", report.total.costUsd.toFixed(5), "size", `${outMeta.width}x${outMeta.height}`);

    // a brush stroke: redrawn from the kept mask, no second model run
    const before = done.processingResult as { at: number };
    await reprocessAsset(ctx.editor, assetId, { edits: { strokes: [{ mode: "erase", r: 0.05, pts: [[0.5, 0.05], [0.6, 0.05]] }] } });
    const again = await runCutJobs(assetId);
    expect(again.imageState).toBe("DONE");
    expect((again.processingResult as { at: number }).at).toBeGreaterThan(before.at);
    expect(await db.cutoutRun.count({ where: { assetId } })).toBe(1);
  });

  it("keeps a phone photo upright: EXIF orientation 6 is honoured, not undone", async () => {
    const { item } = await createBook(ctx.editor, { title: "צילום טלפון" });
    // stored lying on its side with "turn me 90 degrees", exactly as a phone does
    const upright = await photo();
    const stored = await sharp(upright).rotate(270).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
    const { assetId } = await importPhoto(item.id, true, stored);
    await releaseHeldPhotos(ctx.admin, item.id);
    const done = await runCutJobs(assetId);
    expect(done.imageState).toBe("DONE");
    const up = await sharp(upright).metadata();
    expect(up.height!).toBeGreaterThan(up.width!);
    expect(done.processedHeight!).toBeGreaterThan(done.processedWidth!);
  });

  it("leaves an ordinary import as it was: never processed", async () => {
    const { item } = await createBook(ctx.editor, { title: "ספר" });
    const { assetId } = await importPhoto(item.id, false);
    expect((await asset(assetId)).processing).toBeNull();
  });
});
