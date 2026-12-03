import "server-only";
import sharp from "sharp";
import { z } from "zod";
import type { Job } from "@prisma/client";
import { db } from "../db";
import { log } from "../log";
import { storage } from "../storage";
import { focusedCall } from "../ai/focused-call";
import { prepareImages } from "../ai/images";
import { iou, unzoom, validBox, type Box } from "../ai/composition";
import { confirmCloseups, type DirectedFind } from "../ai/cover-director";
import type { CallCategory } from "../ai/limiter";
import type { ResolvedAiSettings } from "../ai/settings";
import type { PlanBrief } from "../design/plan";
import { cropContext, tryMakeCrop } from "./crops";

/*
 * Which close-ups a cover magnifies. Each candidate is looked at on its own, so a cover never shows something other
 * than what it is said to be. A gloss is judged with the whole page in view: handwriting is not enough, it has to be
 * written on the book's own leaf (a slip a consignor left inside is not a gloss), and the most convincing one is taken.
 * A copy whose catalog text stresses handwritten glosses always gets one: when none the book has passes, the glosses
 * are searched for once more, on their own.
 */

export const MAGNIFY_ORDER = ["gloss", "dedication", "signature", "stamp"];

/** The close-ups the director found that the book does not have yet. */
export async function addFinds(organizationId: string, itemId: string, finds: DirectedFind[]) {
  const ids = new Map<DirectedFind, string>();
  const created = new Set<string>();
  const existing = await db.itemCrop.findMany({ where: { inventoryItemId: itemId, removedAt: null }, select: { id: true, sourceAssetId: true, box: true } });
  for (const f of finds) {
    if (!MAGNIFY_ORDER.includes(f.kind)) continue;
    const same = existing.find((c) => c.sourceAssetId === f.assetId && iou(c.box as unknown as Box, f.box) > 0.4);
    if (same) {
      ids.set(f, same.id);
      continue;
    }
    if (f.importance < 2) continue;
    const made = await tryMakeCrop({ organizationId, itemId, assetId: f.assetId, sourceKind: f.sourceKind, box: f.box, kind: f.kind, findingKey: null, caption: f.caption, confidence: f.confidence, forGallery: true, forDesign: true, source: "AI" });
    if (made) {
      ids.set(f, made.id);
      created.add(made.id);
    }
  }
  return { ids, created };
}

const obj = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

const GLOSS_RULES = `לפניך צילומי ספר שבשוליו או בין שורותיו נכתבו הגהות ביד. מצא עד 5 הגהות, מהגדולות, הברורות והקריאות ביותר, רצוי בעמודים שונים.
- רק כתב יד (דיו או עיפרון) שנכתב ישירות על דפי הספר עצמו. אותיות מודפסות, גם קטנות או בשוליים, אינן הגהה.
- פתק, דף או נייר נפרד שהונח בתוך הספר, ומדבקות, אינם הגהה גם כשכתוב בהם ביד: אל תחזיר אותם.
- התיבה צמודה לכתב עצמו עם מעט שוליים, וכוללת שורות שלמות מתחילתן ועד סופן. הגהה ארוכה: החלק הקריא ביותר שלה.
קואורדינטות: שברים 0..1 של התמונה כפי שאתה רואה אותה (x,y = הפינה השמאלית העליונה, w,h = הגודל). מה שלא ברור שהוא כתב יד - אל תחזיר. החזר JSON בלבד.`;

const glossZ = z.object({ regions: z.array(z.object({ imageId: z.string(), x: z.number(), y: z.number(), w: z.number(), h: z.number() })).default([]) });

/** A second look, for glosses alone, over every photo. */
async function searchGlosses(organizationId: string, itemId: string, settings: ResolvedAiSettings, opts: { category: CallCategory; job?: Job | null }) {
  const { images } = await prepareImages(organizationId, itemId, settings.cfg, { manuscript: true });
  if (!images.length) return { made: [] as string[], costUsd: 0 };
  const r = await focusedCall({
    organizationId,
    itemId,
    settings,
    purpose: "cover-glosses",
    category: opts.category,
    job: opts.job ?? null,
    validator: glossZ,
    request: {
      instructions: GLOSS_RULES,
      userText: "# צילומי הספר",
      images: images.map((i) => ({ id: i.id, label: i.label, data: i.data, mime: i.mime, detail: i.detail, width: i.width, height: i.height })),
      schemaName: "cover_glosses",
      schema: obj({ regions: { type: "array", items: obj({ imageId: { type: "string" }, x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } }) } }),
      maxOutputTokens: 12_000,
    },
  });
  const taken = (await db.itemCrop.findMany({ where: { inventoryItemId: itemId }, select: { sourceAssetId: true, box: true } })).map((c) => ({ assetId: c.sourceAssetId, box: c.box as unknown as Box }));
  const made: string[] = [];
  for (const region of r.value.regions.slice(0, 5)) {
    const img = images.find((i) => i.id === region.imageId);
    const box = img ? validBox(region) : null;
    if (!img || !box) continue;
    const full = unzoom(box, img.zoomBox);
    // not a region that was already cut, kept or rejected
    if (taken.some((t) => t.assetId === img.assetId && iou(t.box, full) > 0.5)) continue;
    taken.push({ assetId: img.assetId, box: full });
    const crop = await tryMakeCrop({ organizationId, itemId, assetId: img.assetId, sourceKind: img.source, box: full, kind: "gloss", findingKey: null, caption: "הגהה בכתב יד", confidence: "medium", forGallery: true, forDesign: true, source: "AI" });
    if (crop) made.push(crop.id);
  }
  return { made, costUsd: r.costUsd ?? 0 };
}

const JUDGE_RULES = `אתה מומחה לספרים עתיקים. לפניך מועמדים להגהה בכתב יד. לכל מועמד שתי תמונות: g<n> הקטע עצמו, ו-g<n>-page הצילום כולו שהקטע נחתך ממנו, מסומן בו במלבן אדום.
## what
- gloss = הגהה אמיתית: כתב יד שנכתב ישירות על דף מדפי הספר עצמו (בשוליים, בין השורות, בראש העמוד או בתחתיתו), בדיו או בעיפרון, ליד הטקסט המודפס.
- loose_note = כתוב על פתק, דף או נייר נפרד שהונח בתוך הספר או עליו (קצוות נייר משלו, צבע או מרקם נייר שונה, צל, מונח על גבי העמוד), או על מדבקה. אינו הגהה גם אם יש בו כתב יד: לרוב השאיר אותו המפקיד או המוכר.
- signature = חתימה, רישום בעלות או הקדשה. scribble = שרבוט, ניסיון קולמוס או מחיקה. printed = אותיות מודפסות בלבד. not_writing = אין כתב (קצות דפים, כתם, כריכה).
בספק אם זה נייר נפרד - loose_note.
## legible
0-10: עד כמה הכתב גדול, ברור ונראה היטב בקטע.
## best
המזהים (g<n>) של ההגהות האמיתיות בלבד, מהמשכנעת ביותר לתצוגה בתמונת השער: כתב ישן ואותנטי, ברור וגדול, כמה שורות, ועדיף שורות אופקיות על פני כתיבה לאורך השוליים. כשאין - רשימה ריקה.
החזר JSON בלבד.`;

const WHAT = ["gloss", "loose_note", "signature", "scribble", "printed", "not_writing"] as const;
const judgeZ = z.object({ candidates: z.array(z.object({ id: z.string(), what: z.enum(WHAT).catch("loose_note"), legible: z.number().default(0) })).default([]), best: z.array(z.string()).default([]) });

type Judged = { id: string; sourceAssetId: string; sourceKind: string; box: unknown; storageKey: string };

/** Which of these are real glosses, the most convincing first; and which are not handwriting of the book at all. */
async function judgeGlosses(organizationId: string, itemId: string, settings: ResolvedAiSettings, crops: Judged[], opts: { category: CallCategory; job?: Job | null }) {
  const store = storage();
  const images = (
    await Promise.all(
      crops.map(async (c, n) => {
        const cut = await sharp(await store.getBuffer(c.storageKey)).resize({ width: 1000, height: 1000, fit: "inside" }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
        const page = await cropContext(organizationId, itemId, c);
        return [
          { id: `g${n + 1}`, label: `g${n + 1}`, data: cut.data, mime: "image/jpeg" as const, detail: "high" as const, width: cut.info.width, height: cut.info.height },
          { id: `g${n + 1}-page`, label: `g${n + 1}-page`, data: page.data, mime: "image/jpeg" as const, detail: "high" as const, width: page.width, height: page.height },
        ];
      }),
    )
  ).flat();
  const r = await focusedCall({
    organizationId,
    itemId,
    settings,
    purpose: "cover-gloss-judge",
    category: opts.category,
    job: opts.job ?? null,
    validator: judgeZ,
    request: {
      instructions: JUDGE_RULES,
      userText: "# המועמדים",
      images,
      schemaName: "cover_gloss_judge",
      schema: obj({ candidates: { type: "array", items: obj({ id: { type: "string" }, what: { type: "string", enum: [...WHAT] }, legible: { type: "number" } }) }, best: { type: "array", items: { type: "string" } } }),
      maxOutputTokens: 8000,
    },
  });
  const byId = new Map(crops.map((c, n) => [`g${n + 1}`, c.id]));
  const verdict = new Map(r.value.candidates.map((c) => [byId.get(c.id), c.what]));
  const best = [...new Set(r.value.best.map((id) => byId.get(id)).filter((id): id is string => !!id && verdict.get(id) === "gloss"))];
  const unlisted = crops.map((c) => c.id).filter((id) => verdict.get(id) === "gloss" && !best.includes(id));
  const rejected = crops.map((c) => c.id).filter((id) => ["loose_note", "scribble", "printed", "not_writing"].includes(verdict.get(id) ?? ""));
  return { genuine: [...best, ...unlisted], rejected, costUsd: r.costUsd ?? 0 };
}

type Candidate = { id: string; sourceAssetId: string; sourceKind: string; box: unknown; kind: string; lowResolution: boolean; width: number; height: number; storageKey: string; source: string };

export interface ChosenCloseups {
  magnify: PlanBrief["magnify"];
  costUsd: number;
  calls: number;
}

export async function chooseCloseups(
  organizationId: string,
  itemId: string,
  settings: ResolvedAiSettings,
  opts: { finds: DirectedFind[]; /** the catalog text stresses handwritten glosses */ glossy: boolean; /** pictures on the cover besides the close-up */ pictures: number; category: CallCategory; job?: Job | null },
): Promise<ChosenCloseups> {
  const { ids: found, created } = await addFinds(organizationId, itemId, opts.finds);
  const weight = new Map([...found].map(([f, id]) => [id, f.importance]));
  // a close-up a person cut is wanted: it comes first, of whatever kind, and nothing has to confirm it
  const byPerson = (c: Candidate) => c.source !== "AI";
  const order = (list: Candidate[]) =>
    list
      .filter((c) => byPerson(c) || MAGNIFY_ORDER.includes(c.kind))
      .sort((a, b) => Number(byPerson(b)) - Number(byPerson(a)) || (weight.get(b.id) ?? 0) - (weight.get(a.id) ?? 0) || MAGNIFY_ORDER.indexOf(a.kind) - MAGNIFY_ORDER.indexOf(b.kind) || Number(a.lowResolution) - Number(b.lowResolution) || b.width * b.height - a.width * a.height);
  const load = () => db.itemCrop.findMany({ where: { inventoryItemId: itemId, removedAt: null, forDesign: true }, orderBy: { createdAt: "desc" }, select: { id: true, kind: true, lowResolution: true, width: true, height: true, storageKey: true, source: true, sourceAssetId: true, sourceKind: true, box: true } });
  let costUsd = 0;
  let calls = 0;

  /** looks at the candidates; a close-up made just now that does not show what it was made for is not kept */
  const look = async (candidates: Candidate[]) => {
    if (!candidates.length) return [] as Candidate[];
    calls++;
    try {
      const store = storage();
      const check = await confirmCloseups(organizationId, itemId, settings, await Promise.all(candidates.map(async (c) => ({ id: c.id, kind: c.kind, data: await store.getBuffer(c.storageKey) }))), { category: opts.category, job: opts.job });
      costUsd += check.costUsd;
      const wrong = candidates.filter((c) => created.has(c.id) && !check.shows.has(c.id)).map((c) => c.id);
      if (wrong.length) await db.itemCrop.updateMany({ where: { id: { in: wrong } }, data: { removedAt: new Date() } });
      return candidates.filter((c) => check.ids.has(c.id));
    } catch (err) {
      log.warn("close-up check failed, the cover goes without close-ups", { itemId, err });
      return [] as Candidate[];
    }
  };
  /** the real glosses among these, best first; what turns out not to be one (a loose slip, print) is not kept */
  const judge = async (candidates: Candidate[]) => {
    if (!candidates.length) return [] as Candidate[];
    calls++;
    try {
      const verdict = await judgeGlosses(organizationId, itemId, settings, candidates, opts);
      costUsd += verdict.costUsd;
      if (verdict.rejected.length) await db.itemCrop.updateMany({ where: { id: { in: verdict.rejected }, source: "AI" }, data: { removedAt: new Date() } });
      return verdict.genuine.map((id) => candidates.find((c) => c.id === id)!);
    } catch (err) {
      log.warn("gloss judgment failed, no gloss goes on the cover", { itemId, err });
      return [] as Candidate[];
    }
  };
  // writing down a margin is a thin sideways strip on the cover: a gloss in level lines is read, even at a lower resolution
  const level = (c: Candidate) => c.width / c.height >= 0.4;

  const all = order(await load());
  const mine = all.filter(byPerson);
  let genuine = [...mine.filter((c) => c.kind === "gloss"), ...(await judge(all.filter((c) => c.kind === "gloss" && !byPerson(c)).slice(0, 10)))];
  if (opts.glossy && !genuine.some(level)) {
    try {
      calls++;
      const again = await searchGlosses(organizationId, itemId, settings, opts);
      costUsd += again.costUsd;
      genuine = [...genuine, ...(await judge(order((await load()).filter((c) => again.made.includes(c.id)))))];
    } catch (err) {
      log.warn("gloss search failed", { itemId, err });
    }
    if (!genuine.length) log.warn("no real gloss found for a copy that has glosses", { itemId });
  }
  const gloss = genuine.find(level) ?? genuine[0];
  const others = await look(all.filter((c) => !byPerson(c) && c.kind !== "gloss").slice(0, 5));
  const rest = order([...mine.filter((c) => c.kind !== "gloss"), ...others]);
  // the gloss leads when the copy is about its glosses, or when it was made for this cover; else it takes its turn
  const sure = !gloss ? rest : opts.glossy ? [gloss, ...rest] : order([gloss, ...rest]);
  const first = sure[0];
  // a wide gloss already spans the foot of the cover: beside several title pages a second close-up only crowds it
  const second = first && first.width / first.height > 2.6 && opts.pictures > 1 ? undefined : sure.find((c) => first && c.kind !== first.kind && !c.lowResolution);
  const chosen = [first, second].filter((c): c is Candidate => !!c);
  return { magnify: chosen.map((c) => ({ ref: `c:${c.id}`, shape: c.width / c.height > 2.2 ? ("rect" as const) : ("oval" as const) })), costUsd, calls };
}
