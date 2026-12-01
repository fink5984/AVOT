/**
 * Re-runs the processing of existing photos with the CURRENT engine and each photo's OWN stored settings and manual edits
 * (nothing about the settings changes). Made for the bright-green-edge fix: photos processed before it can be redone.
 *
 *   npm run reprocess-photos -w apps/web -- <inventoryNumber | assetId> [...] [--apply]
 *   npm run reprocess-photos -w apps/web -- --rollback <rollback file>
 *
 * Without --apply nothing is written: a before/after page goes to ./fix-crop-reports.
 * With --apply the new files are written under NEW storage keys (the previous files stay in storage), the photo points
 * at them, and the previous state is saved first to ./fix-crop-reports/reprocess-rollback-<time>.json.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { Prisma } from "@prisma/client";
import { db } from "../src/server/db";
import { storage } from "../src/server/storage";
import { processBook } from "../src/server/services/book-image";
import { deriveImages, flattenColor, parseProcessing, resultInfo } from "../src/server/services/derivatives";

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[i + 1]! : "true") : undefined;
};
const targets = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1] === "--rollback"));
const REPORTS = path.resolve(process.cwd(), "fix-crop-reports");
const apply = flag("apply") === "true";

/** pixels that are saturated bright green with dark red/blue: the signature of the wrapped-green bug */
async function brightGreen(buf: Buffer) {
  const { data, info } = await sharp(buf).flatten({ background: "#ffffff" }).raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  let n = 0;
  let x0 = info.width, y0 = info.height, x1 = 0, y1 = 0;
  for (let y = 0; y < info.height; y++)
    for (let x = 0; x < info.width; x++) {
      const o = (y * info.width + x) * ch;
      const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
      if (g > 150 && Math.max(r, b) < 90 && g - Math.max(r, b) > 100) {
        n++;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  return { n, box: n ? { x0, y0, x1, y1 } : null, width: info.width, height: info.height };
}

/** the densest bright-green spot (a 360px window) of a picture, for a close look before / after */
async function hotspot(buf: Buffer): Promise<{ left: number; top: number; width: number; height: number } | null> {
  const { data, info } = await sharp(buf).flatten({ background: "#ffffff" }).raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const cell = 60;
  const gw = Math.ceil(info.width / cell), gh = Math.ceil(info.height / cell);
  const grid = new Uint32Array(gw * gh);
  for (let y = 0; y < info.height; y++)
    for (let x = 0; x < info.width; x++) {
      const o = (y * info.width + x) * ch;
      const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
      if (g > 150 && Math.max(r, b) < 90 && g - Math.max(r, b) > 100) grid[Math.floor(y / cell) * gw + Math.floor(x / cell)]!++;
    }
  let best = 0, bi = -1;
  for (let i = 0; i < grid.length; i++) if (grid[i]! > best) (best = grid[i]!), (bi = i);
  if (bi < 0) return null;
  const size = Math.min(360, info.width, info.height);
  const cx = (bi % gw) * cell + cell / 2, cy = Math.floor(bi / gw) * cell + cell / 2;
  return { left: Math.max(0, Math.min(info.width - size, Math.round(cx - size / 2))), top: Math.max(0, Math.min(info.height - size, Math.round(cy - size / 2))), width: size, height: size };
}

async function rollback(file: string) {
  const snap = JSON.parse(readFileSync(file, "utf8")) as { id: string; newKey: string; previous: Record<string, unknown> }[];
  for (const s of snap) {
    const p = s.previous as { processing: unknown; processingResult: unknown } & Record<string, never>;
    const r = await db.photoAsset.updateMany({
      where: { id: s.id, processedKey: s.newKey },
      data: {
        processedKey: p.processedKey,
        processedMime: p.processedMime,
        processedWidth: p.processedWidth,
        processedHeight: p.processedHeight,
        thumbKey: p.thumbKey,
        previewKey: p.previewKey,
        imageState: p.imageState,
        processingResult: p.processingResult === null ? Prisma.DbNull : (p.processingResult as object),
      },
    });
    console.log(s.id, r.count ? "restored" : "not restored (changed since)");
  }
}

async function main() {
  const rb = flag("rollback");
  if (rb) return rollback(rb);
  if (targets.length === 0) throw new Error("usage: reprocess-photos <inventoryNumber | assetId> ... [--apply]  |  --rollback <file>");
  mkdirSync(REPORTS, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const snapFile = path.join(REPORTS, `reprocess-rollback-${stamp}.json`);
  const snap: { id: string; newKey: string; previous: Record<string, unknown> }[] = [];
  const cards: string[] = [];
  let totalBefore = 0, totalAfter = 0;

  for (const t of targets) {
    const assets = await db.photoAsset.findMany({
      where: { deletedAt: null, imageState: { in: ["DONE", "NEEDS_REVIEW"] }, OR: [...(/^[0-9a-f-]{36}$/i.test(t) ? [{ id: t }] : []), { item: { inventoryNumber: t } }] },
      include: { files: true, item: { select: { inventoryNumber: true } } },
      orderBy: [{ category: "asc" }, { sortOrder: "asc" }],
    });
    if (!assets.length) console.warn(t, "— no processed photos found");
    for (const a of assets) {
      const label = `${a.item.inventoryNumber} ${a.category} ${a.sortOrder} (${a.id.slice(0, 8)})`;
      try {
        const stored = parseProcessing(a.processing);
        const primary = a.files.find((f) => f.role === "PRIMARY" && f.uploadStatus === "VERIFIED");
        if (!stored || !primary || !a.processedKey) {
          console.warn(label, "— no settings / original / processed file, skipped");
          continue;
        }
        const s = storage();
        const input = await s.getBuffer(primary.storageKey);
        if (createHash("sha256").update(input).digest("hex") !== primary.sha256) {
          console.warn(label, "— original checksum mismatch, skipped");
          continue;
        }
        const beforeBuf = await s.getBuffer(a.processedKey);
        const book = await processBook(input, stored, "full");
        const [before, after] = await Promise.all([brightGreen(beforeBuf), brightGreen(book.data)]);
        totalBefore += before.n;
        totalAfter += after.n;
        const same = book.width === a.processedWidth && book.height === a.processedHeight;
        console.log(label, `bright green ${before.n} -> ${after.n}`, same ? "same size" : `size ${a.processedWidth}x${a.processedHeight} -> ${book.width}x${book.height}`, book.status);

        const flat = flattenColor(stored);
        const small = (b: Buffer) => sharp(b).resize({ width: 640, height: 640, fit: "inside" }).flatten({ background: flat }).jpeg({ quality: 82 }).toBuffer();
        const spot = await hotspot(beforeBuf);
        const zoom = async (b: Buffer) => (spot && same ? sharp(b).flatten({ background: flat }).extract(spot).resize({ width: 640, kernel: "nearest" }).jpeg({ quality: 88 }).toBuffer() : null);
        const img = (b: Buffer | null) => (b ? `<img src="data:image/jpeg;base64,${b.toString("base64")}">` : "");
        const [sb, sa, zb, za] = await Promise.all([small(beforeBuf), small(book.data), zoom(beforeBuf), zoom(book.data)]);
        cards.push(
          `<section><h3>${label}</h3><p>נקודות ירוק בוהק: לפני ${before.n.toLocaleString()} ← אחרי ${after.n.toLocaleString()}</p>` +
            `<div class=p><figure>${img(sb)}<figcaption>לפני</figcaption></figure><figure>${img(sa)}<figcaption>אחרי</figcaption></figure></div>` +
            (zb ? `<div class=p><figure>${img(zb)}<figcaption>לפני — הגדלה</figcaption></figure><figure>${img(za)}<figcaption>אחרי — הגדלה</figcaption></figure></div>` : "") +
            `</section>`,
        );

        if (!apply) continue;
        const tag = `re${stamp.replace(/\D/g, "").slice(0, 12)}`;
        const nk = {
          processed: `orgs/${a.organizationId}/processed/${a.id}/book.${tag}.${book.ext}`,
          thumb: `orgs/${a.organizationId}/derived/${a.id}/thumb.${tag}.webp`,
          preview: `orgs/${a.organizationId}/derived/${a.id}/preview.${tag}.jpg`,
        };
        const { thumb, preview } = await deriveImages(book.data, flat);
        await s.putBuffer(nk.processed, book.data, book.mime);
        await s.putBuffer(nk.thumb, thumb, "image/webp");
        await s.putBuffer(nk.preview, preview, "image/jpeg");
        const back = await sharp(await s.getBuffer(nk.processed)).metadata();
        if (back.width !== book.width || back.height !== book.height) throw new Error("verification of the written file failed");
        snap.push({
          id: a.id,
          newKey: nk.processed,
          previous: {
            processedKey: a.processedKey, processedMime: a.processedMime, processedWidth: a.processedWidth, processedHeight: a.processedHeight,
            thumbKey: a.thumbKey, previewKey: a.previewKey, imageState: a.imageState, processingResult: a.processingResult,
          },
        });
        writeFileSync(snapFile, JSON.stringify(snap, null, 1)); // before the flip
        const r = await db.photoAsset.updateMany({
          where: { id: a.id, processedKey: a.processedKey },
          data: {
            processedKey: nk.processed, processedMime: book.mime, processedWidth: book.width, processedHeight: book.height,
            thumbKey: nk.thumb, previewKey: nk.preview, imageState: book.status,
            processingResult: { ...resultInfo(book, stored), batch: "reprocess-green-wrap" } as object,
          },
        });
        console.log("  updated:", r.count === 1 ? "yes" : "NO (the photo changed meanwhile)");
      } catch (e) {
        console.warn(label, "failed:", e instanceof Error ? e.message : e);
      }
    }
  }
  const html = `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><title>עיבוד מחדש</title><style>body{font-family:Segoe UI,Arial;background:#f4f4f2;margin:20px}section{background:#fff;border-radius:8px;padding:10px 14px;margin-bottom:14px}.p{display:flex;gap:10px;flex-wrap:wrap}figure{margin:0;text-align:center;flex:1 1 300px}img{max-width:100%;border:1px solid #ddd}</style><h1>עיבוד מחדש — ${apply ? "בוצע" : "תצוגה בלבד"}</h1><p>סה"כ נקודות ירוק בוהק: לפני ${totalBefore.toLocaleString()} ← אחרי ${totalAfter.toLocaleString()}</p>${cards.join("")}</html>`;
  const out = path.join(REPORTS, `reprocess-${stamp}.html`);
  writeFileSync(out, html);
  console.log(`\ntotal bright green ${totalBefore} -> ${totalAfter}\nreport: ${out}`);
  if (apply && snap.length) console.log(`rollback: npm run reprocess-photos -w apps/web -- --rollback "${snapFile}"`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
