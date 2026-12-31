import "server-only";
import sharp from "sharp";
import { z } from "zod";
import { ANALYSIS_JSON_SCHEMA, parseAnswer } from "./schema";
import { log } from "../log";
import type { ProviderRequest, ProviderResponse } from "./providers/types";

/*
 * One engine of the experiment, in two looks. First the regular reading, in which the engine also boxes every place
 * with handwriting or a stamp. Then those places are cut from the ORIGINAL file at full resolution and sent back to
 * the same engine, which reads them again and corrects its headline and description. Every inscription is looked at
 * again, not only the ones the engine doubts: it can be sure and wrong. A failed second look keeps the first answer.
 */

/** every page goes in at this size (the most Claude reads), not only the title page: handwriting on inner pages is small */
export const LAB_PAGE_EDGE = 2576;
const MAX_CROPS = 16;
/** room left around the engine's box: its boxes are often tight or slightly off */
const PAD = 0.25;

const str = { type: "string" };
const num = { type: "number" };
const object = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

const base = ANALYSIS_JSON_SCHEMA as unknown as { properties: Record<string, unknown>; required: string[] };
const FIRST_SCHEMA = {
  ...base,
  required: [...base.required, "inscriptions"],
  properties: {
    ...base.properties,
    inscriptions: {
      type: "array",
      description: `up to ${MAX_CROPS} places with handwriting or a stamp that matter most (ownership, signature, dedication, glosses), to be looked at again from close up. Include them even when you believe you read them. x,y,w,h are fractions 0..1 of the image with this id as seen (origin top-left), never pixels`,
      items: object({ imageId: str, kind: { type: "string", enum: ["ownership", "gloss", "other"], description: "ownership = a place that says whose copy this is or was (inscription, signature, stamp, dedication, deed of sale)" }, x: num, y: num, w: num, h: num, reading: { type: "string", description: "what you read there, [?] for doubtful words" } }),
    },
  },
};

const SECOND_SCHEMA = object({
  readings: { type: "array", items: object({ crop: num, text: str }) },
  catalog: object({ headline: str, description: str, boldPhrases: { type: "array", items: str } }),
});

const answerZ = z.object({ catalog: z.object({ headline: z.string().nullable(), description: z.string().nullable(), boldPhrases: z.array(z.string()).optional() }) });
const inscriptionsZ = z.object({ inscriptions: z.array(z.object({ imageId: z.string(), kind: z.string().default("other"), x: z.number(), y: z.number(), w: z.number(), h: z.number(), reading: z.string() })).default([]) });
const readingsZ = z.object({ readings: z.array(z.object({ crop: z.number(), text: z.string() })).default([]) });

export interface LabImage {
  id: string;
  /** the storage object the sent picture was made from, and the view rotation it was given */
  sourceKey: string;
  rotation: number;
  zoomBox: { x: number; y: number; w: number; h: number } | null;
}

export interface LabAnswer {
  catalog: z.infer<typeof answerZ>["catalog"];
  model: string;
  usage: ProviderResponse["usage"];
  /** what was read in each close-up (empty when there was nothing to look at) */
  readings: string[];
  /** where the close-ups were cut, in fractions of the original picture */
  places: { sourceKey: string; rotation: number; kind: string; box: { x: number; y: number; w: number; h: number } }[];
}

const SECOND_TEXT = (first: string) => `# מבט שני מקרוב
כבר ניתחת את הפריט. אלה התוצאות הראשונות שלך ומה שקראת בכל מקום:

${first}

עכשיו מצורפים אותם מקומות, חתוכים מהצילום המקורי ברזולוציה מלאה (crop-1, crop-2 ... לפי הסדר).
- קרא כל קטע מחדש אות באות, בלי להסתמך על הקריאה הקודמת. מילה שאינך בטוח בה סמן [?].
- חפש במיוחד שמות, שמות משפחה, שם עיר, שמות ספרים שהכותב מפנה אליהם, ורמזי קרבה כמו "זקני", "אבי", "חותני": הם שקובעים את הייחוס.
- החזר את הכותרת והתיאור המתוקנים לפי הקריאה החדשה, באותם כללים ובאותו אורך מוגבל. מה שלא השתנה השאר כמו שהוא. ייחוס שלא נתמך בקטעים - הסר או כתוב "ככל הנראה".`;

export async function cropOf(source: Buffer, rotation: number, box: { x: number; y: number; w: number; h: number }) {
  const oriented = await sharp(source).rotate().toBuffer();
  const full = rotation ? await sharp(oriented).rotate(rotation).toBuffer() : oriented;
  const meta = await sharp(full).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const x0 = Math.max(0, Math.floor((box.x - box.w * PAD) * width));
  const y0 = Math.max(0, Math.floor((box.y - box.h * PAD) * height));
  const x1 = Math.min(width, Math.ceil((box.x + box.w * (1 + PAD)) * width));
  const y1 = Math.min(height, Math.ceil((box.y + box.h * (1 + PAD)) * height));
  if (x1 - x0 < 20 || y1 - y0 < 20) return null;
  return sharp(full).extract({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 }).resize({ width: 1800, height: 1800, fit: "inside" }).flatten({ background: "#ffffff" }).jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true });
}

export async function readWithCloserLook(
  generate: (req: ProviderRequest) => Promise<ProviderResponse>,
  req: ProviderRequest,
  images: LabImage[],
  load: (key: string) => Promise<Buffer>,
): Promise<LabAnswer> {
  const first = await generate({ ...req, schema: FIRST_SCHEMA as unknown as Record<string, unknown> });
  const catalog = parseAnswer(first.text, answerZ).catalog;
  const done: LabAnswer = { catalog, model: first.model, usage: first.usage, readings: [], places: [] };
  try {
    const found = parseAnswer(first.text, inscriptionsZ).inscriptions.slice(0, MAX_CROPS);
    const crops: ProviderRequest["images"] = [];
    const notes: string[] = [];
    for (const f of found) {
      const img = images.find((i) => i.id === f.imageId);
      if (!img) continue;
      const z = img.zoomBox;
      const box = z ? { x: z.x + f.x * z.w, y: z.y + f.y * z.h, w: f.w * z.w, h: f.h * z.h } : f;
      const cut = await cropOf(await load(img.sourceKey), img.rotation, box);
      if (!cut) continue;
      done.places.push({ sourceKey: img.sourceKey, rotation: img.rotation, kind: f.kind, box });
      const id = `crop-${crops.length + 1}`;
      crops.push({ id, label: `${id} · קטע מתוך ${img.id}`, data: cut.data, mime: "image/jpeg", detail: "high", width: cut.info.width, height: cut.info.height });
      notes.push(`${id}: ${f.reading}`);
    }
    if (!crops.length) return done;
    const second = await generate({
      ...req,
      userText: SECOND_TEXT(`כותרת: ${catalog.headline}\n\nתיאור:\n${catalog.description}\n\n${notes.join("\n")}`),
      images: crops,
      schemaName: "closer_look",
      schema: SECOND_SCHEMA as unknown as Record<string, unknown>,
    });
    const sum = (k: "inputTokens" | "cachedInputTokens" | "outputTokens" | "extraReasoningTokens" | "reasoningTokens") => (first.usage?.[k] ?? 0) + (second.usage?.[k] ?? 0);
    done.usage = first.usage && second.usage ? { ...first.usage, inputTokens: sum("inputTokens"), cachedInputTokens: sum("cachedInputTokens"), outputTokens: sum("outputTokens"), extraReasoningTokens: sum("extraReasoningTokens"), reasoningTokens: sum("reasoningTokens") } : first.usage;
    done.catalog = parseAnswer(second.text, answerZ).catalog;
    done.readings = parseAnswer(second.text, readingsZ).readings.map((r) => r.text);
  } catch (err) {
    log.warn("ai lab closer look failed", { model: first.model, err });
  }
  return done;
}
