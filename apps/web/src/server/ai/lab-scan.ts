import "server-only";
import sharp from "sharp";
import { z } from "zod";
import { log } from "../log";
import { parseAnswer } from "./schema";
import type { ProviderRequest, ProviderResponse } from "./providers/types";

/*
 * A second look for owners' names on the pages people write on. A whole page shrinks a faded line to nothing, and pen
 * trials in dark ink lie on top of it: every such page is read in four overlapping pieces, each one alone, as it is and
 * with the dark ink painted over so the faded layer stands out. No name is suggested to the reader.
 */

const PAGES = 6;
const AT_ONCE = 5;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ownership"],
  properties: { ownership: { type: "array", items: { type: "object", additionalProperties: false, required: ["text", "sure"], properties: { text: { type: "string" }, sure: { type: "boolean" } } } } },
};
const answerZ = z.object({ ownership: z.array(z.object({ text: z.string(), sure: z.boolean() })).default([]) });

export interface ScanTile {
  imageId: string;
  data: Buffer;
  width: number;
  height: number;
  found: { text: string; sure: boolean }[];
}

/** the faded ink alone: what is much darker than the paper is painted over with the paper colour, the rest is stretched */
async function faded(jpeg: Buffer) {
  const { data, info } = await sharp(jpeg).grayscale().raw().toBuffer({ resolveWithObject: true });
  const paper = [...data].sort((a, b) => a - b)[data.length >> 1] ?? 200;
  for (let i = 0; i < data.length; i++) data[i] = data[i]! < paper - 85 ? paper : Math.max(0, Math.min(255, paper + (data[i]! - paper) * 2.4));
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 1 } }).jpeg({ quality: 90 }).toBuffer();
}

/** four overlapping quarters of the page without its white surround; a quarter with nothing written is left out */
async function quarters(imageId: string, source: Buffer, rotation: number) {
  const oriented = await sharp(source).rotate().toBuffer();
  const full = rotation ? await sharp(oriented).rotate(rotation).toBuffer() : oriented;
  const page = await sharp(full)
    .trim({ background: "#ffffff", threshold: 25 })
    .png()
    .toBuffer({ resolveWithObject: true })
    .catch(() => sharp(full).png().toBuffer({ resolveWithObject: true }));
  const w = Math.round(page.info.width * 0.56);
  const h = Math.round(page.info.height * 0.56);
  const tiles: ScanTile[] = [];
  for (const top of [0, page.info.height - h])
    for (const left of [0, page.info.width - w]) {
      const tile = await sharp(page.data).extract({ left, top, width: w, height: h }).resize({ width: 2000, height: 2000, fit: "inside" }).flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
      const { data } = await sharp(tile.data).resize({ width: 500 }).grayscale().raw().toBuffer({ resolveWithObject: true });
      const paper = [...data].sort((a, b) => a - b)[data.length >> 1] ?? 200;
      const ink = data.reduce((n, v) => n + (v < paper - 45 ? 1 : 0), 0) / data.length;
      if (ink > 0.006) tiles.push({ imageId, data: tile.data, width: tile.info.width, height: tile.info.height, found: [] });
    }
  return tiles;
}

export async function scanForOwners(
  generate: (req: ProviderRequest) => Promise<ProviderResponse>,
  pages: { id: string; sourceKey: string; rotation: number }[],
  load: (key: string) => Promise<Buffer>,
) {
  const tiles = (await Promise.all(pages.slice(0, PAGES).map(async (p) => quarters(p.id, await load(p.sourceKey), p.rotation)))).flat();
  const usages: ProviderResponse["usage"][] = [];
  const read = async (tile: ScanTile) => {
    const images = [tile.data, await faded(tile.data)].map((data, i) => ({ id: `t${i}`, label: i ? "אותו קטע בעיבוד שמבליט דיו דהויה" : "הקטע כמו שהוא", data, mime: "image/jpeg" as const, detail: "high" as const, width: tile.width, height: tile.height }));
    try {
      const res = await generate({
        instructions: "אתה מומחה בקריאת כתב יד עברי ורישומי בעלות.",
        cacheKey: "avot-cheap-scan",
        userText:
          'חלק מדף בספר עברי ישן, פעמיים: כמו שהוא, ועיבוד שמבליט דיו דהויה (הדיו הכהה נמחקה בו). המשימה היחידה: למצוא כל רישום בעלות - שם של אדם שהספר שלו ("שייך ל...", "זה הספר...", "קנין", חתימה עם תואר, שטר קנייה). רישום ישן בדיו חומה דקה ודהויה עשוי להימצא מתחת לקשקושים, תרגולי קולמוס וחתימות בדיו כהה ומעליהם - קרא אותו בנפרד מהם. תמלל אות באות, מילה מסופקת [?]. אל תשלים מהידע שלך. אם אין - מערך ריק.',
        images,
        schemaName: "cheap_scan",
        schema: SCHEMA,
        maxOutputTokens: 12_000,
        timeoutMs: 5 * 60 * 1000,
        inlineBytes: 18 * 1024 * 1024,
      });
      usages.push(res.usage);
      tile.found = parseAnswer(res.text, answerZ).ownership;
    } catch (err) {
      // one unreadable piece does not stop the analysis
      log.warn("cheap route scan failed", { err });
    }
  };
  for (let i = 0; i < tiles.length; i += AT_ONCE) await Promise.all(tiles.slice(i, i + AT_ONCE).map(read));
  return { tiles: tiles.filter((t) => t.found.length), usages };
}
