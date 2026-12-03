/*
 * The composition step of the pipeline (after the item was understood from its photos and researched): one text-only
 * request that returns the highlight, the catalog text, categories, the price estimate, the gallery, the close-ups
 * and the cover brief - and the pure server-side guards over that answer (nothing it names that does not exist is
 * kept; important findings always get their evidence picture).
 *
 * Pure: unit tested.
 */
import { z } from "zod";
import { BADGE_CODES, designCopySchema, MAGNIFIER_SHAPES } from "../design/types";
import type { DesignFamily } from "./pipeline-settings";
import { CONFIDENCES, CROP_KINDS, type AnalysisResult, type CropKind, type ImageRole } from "./schema";

export const COMPOSITION_VERSION = "avot-compose-2026-12-03.1";

/* ───────────── what the photos showed, with stable keys ───────────── */

export interface ImageFact {
  /** run id of the full image: img-01 */
  id: string;
  assetId: string;
  category: string;
  role: ImageRole | null;
  shows: string;
  quality: "good" | "acceptable" | "poor";
  duplicateOf: string | null;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CropFact {
  /** c1, c2 … */
  key: string;
  /** the full image the box refers to (a zoom's box is already converted) */
  imageId: string;
  assetId: string;
  kind: CropKind;
  box: Box;
  findingKey: string | null;
  caption: string | null;
  reason: string | null;
  confidence: "high" | "medium" | "low";
}

export interface FindingFact {
  key: string;
  kind: string;
  transcription: string | null;
  reading: string;
  attribution: string | null;
  significance: string | null;
  importance: "main" | "secondary" | "minor";
  imageIds: string[];
}

export interface SentImage {
  id: string;
  assetId: string;
  zoomOf: string | null;
  zoomBox: Box | null;
}

/** x/y/w/h as fractions of the image: anything else (pixels, 0..1000, off the image) is rejected, never guessed. */
export function validBox(b: { x: number; y: number; w: number; h: number } | null | undefined): Box | null {
  if (!b) return null;
  const v = [b.x, b.y, b.w, b.h];
  if (v.some((n) => !Number.isFinite(n) || n < -0.001 || n > 1.001)) return null;
  const x = Math.max(0, b.x);
  const y = Math.max(0, b.y);
  const w = Math.min(b.w, 1 - x);
  const h = Math.min(b.h, 1 - y);
  if (w < 0.02 || h < 0.01) return null;
  return { x: round(x), y: round(y), w: round(w), h: round(h) };
}
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** A box given on a zoomed half, expressed on the full image. */
export function unzoom(box: Box, zoomBox: Box | null): Box {
  if (!zoomBox) return box;
  return { x: round(zoomBox.x + box.x * zoomBox.w), y: round(zoomBox.y + box.y * zoomBox.h), w: round(box.w * zoomBox.w), h: round(box.h * zoomBox.h) };
}

export function iou(a: Box, b: Box): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

const CROP_OF_FINDING: Record<string, CropKind> = { signature: "signature", dedication: "dedication", stamp: "stamp", handwritten_note: "gloss", ownership_mark: "stamp", bookplate: "other", censor_mark: "other", damage: "damage", special_feature: "other", other: "other" };

/** Stable keys for findings, image facts and close-up candidates, with every box converted to its full image. */
export function visualFacts(result: AnalysisResult, sent: SentImage[]) {
  const byId = new Map(sent.map((s) => [s.id, s]));
  const full = (id: string): string | null => {
    const s = byId.get(id);
    return s ? (s.zoomOf ?? s.id) : null;
  };
  const reviewed = new Map(result.imagesReviewed.map((r) => [r.imageId, r]));
  const images: ImageFact[] = sent
    .filter((s) => !s.zoomOf)
    .map((s) => {
      const r = reviewed.get(s.id);
      const dup = r?.duplicateOf ? full(r.duplicateOf) : null;
      return { id: s.id, assetId: s.assetId, category: "", role: r?.role ?? null, shows: r?.shows ?? "", quality: r?.quality ?? (r?.usable === false ? "poor" : "acceptable"), duplicateOf: dup && dup !== s.id ? dup : null };
    });
  const findings: FindingFact[] = result.findings.map((f, i) => ({
    key: `f${i + 1}`,
    kind: f.kind,
    transcription: f.transcription,
    reading: f.reading,
    attribution: f.attribution,
    significance: f.significance,
    importance: f.importance ?? (f.kind === "damage" ? "minor" : "secondary"),
    imageIds: [...new Set(f.imageIds.map(full).filter((x): x is string => !!x))],
  }));
  const crops: CropFact[] = [];
  const dropped: string[] = [];
  const add = (imageRef: string, raw: { x: number; y: number; w: number; h: number }, c: Omit<CropFact, "key" | "imageId" | "assetId" | "box">) => {
    const s = byId.get(imageRef);
    const box = validBox(raw);
    if (!s || !box) {
      dropped.push(`${imageRef}: ${c.kind}`);
      return;
    }
    const imageId = s.zoomOf ?? s.id;
    const mapped = unzoom(box, s.zoomOf ? s.zoomBox : null);
    const same = crops.find((x) => x.imageId === imageId && iou(x.box, mapped) > 0.6);
    if (same) {
      same.findingKey ??= c.findingKey;
      return;
    }
    crops.push({ key: `c${crops.length + 1}`, imageId, assetId: s.assetId, box: mapped, ...c });
  };
  result.findings.forEach((f, i) => {
    if (f.region) add(f.region.imageId, f.region, { kind: CROP_OF_FINDING[f.kind] ?? "other", findingKey: `f${i + 1}`, caption: null, reason: f.significance, confidence: f.confidence ?? "medium" });
  });
  for (const c of result.cropCandidates ?? []) add(c.imageId, c, { kind: c.kind, findingKey: null, caption: c.caption, reason: c.reason, confidence: c.confidence });
  return { images, findings, crops, dropped };
}

/* ───────────── the request ───────────── */

export interface CompositionContext {
  categories: string[];
  attributes: string[];
  gallery: { targetMin: number; targetMax: number; policy: string };
  families: DesignFamily[];
  currency: string;
  designWanted: boolean;
}

const nstr = (description?: string) => ({ type: ["string", "null"], ...(description ? { description } : {}) });
const nnum = { type: ["number", "null"] };
const strArr = (description?: string) => ({ type: "array", items: { type: "string" }, ...(description ? { description } : {}) });
const obj = (properties: Record<string, unknown>, description?: string) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties, ...(description ? { description } : {}) });
const enumOf = (values: readonly string[]) => ({ type: "string", enum: [...values] });
const nullableEnumOf = (values: readonly string[]) => ({ type: ["string", "null"], enum: [...values, null] });

export function compositionSchema(c: CompositionContext) {
  const copy = obj({
    titleHe: { type: "string", description: "the work's name as it appears in the headline or description" },
    subtitleHe: nstr(),
    titleEn: nstr("English transliteration of titleHe"),
    subtitleEn: nstr(),
    authorHe: nstr("only if named in the description"),
    placeHe: nstr(),
    placeEn: nstr(),
    yearHe: nstr("the Hebrew year exactly as in the description"),
    yearEn: nstr("the civil year"),
    hookHe: nstr("one very short selling line, only about an established fact written in the description"),
    hookEn: nstr(),
    badges: { type: "array", items: enumOf(BADGE_CODES), description: "only badges the description states as facts" },
    quotes: obj({ titleHe: nstr(), authorHe: nstr(), placeHe: nstr(), yearHe: nstr(), subtitleHe: nstr(), hookHe: nstr() }, "for each value: the exact passage of the final headline/description it was taken from (copied verbatim)"),
  });
  return obj({
    highlight: obj({ main: nstr("the single most important established feature; null when nothing special"), reason: nstr(), verified: { type: "boolean" }, secondary: strArr("secondary features"), imageIds: strArr("images that show it") }),
    headline: nstr("short catalog headline: starts with the most important unique feature when there is one"),
    description: nstr("full professional catalog description in Hebrew"),
    conditionNotes: nstr("condition of the copy, one paragraph"),
    boldPhrases: strArr("exact phrases of the description"),
    claims: { type: "array", items: obj({ claim: { type: "string" }, sourceIds: strArr(), scope: enumOf(["work", "edition", "copy"]) }) },
    contradictions: strArr(),
    requiresReview: { type: "array", items: obj({ field: { type: "string" }, reason: { type: "string" } }) },
    categories: obj({ primary: nullableEnumOf(c.categories), secondary: { type: "array", items: enumOf(c.categories.length ? c.categories : ["-"]) }, attributes: { type: "array", items: enumOf(c.attributes.length ? c.attributes : ["-"]) }, confidence: enumOf(CONFIDENCES) }),
    valuation: obj({ low: nnum, high: nnum, mid: nnum, opening: nnum, confidence: nullableEnumOf(CONFIDENCES), rationale: nstr(), warning: nstr(), factorsUp: strArr(), factorsDown: strArr() }),
    gallery: obj({ images: { type: "array", items: obj({ id: { type: "string", description: "image id (img-..) or close-up key (c..)" }, reason: { type: "string" }, evidenceFor: strArr("finding keys (f..) or short claims it proves") }) }, main: nstr("the best first picture (an image id)"), missingEvidence: strArr("claims in the description with no picture that proves them") }),
    crops: { type: "array", items: obj({ key: { type: "string" }, forGallery: { type: "boolean" }, forDesign: { type: "boolean" }, caption: nstr("short Hebrew caption") }) },
    design: obj({
      needed: { type: "boolean", description: "false = a plain photo is the better cover" },
      family: enumOf([...c.families, "plain"]),
      reason: nstr(),
      mainImages: strArr("1-3 image ids / close-up keys for the cover, most important first"),
      magnify: { type: "array", items: obj({ key: { type: "string" }, shape: enumOf(MAGNIFIER_SHAPES), captionHe: nstr(), captionEn: nstr(), quote: nstr("the passage of the description the caption rests on") }) },
      copy,
    }),
  });
}

export const COMPOSITION_RULES = `# שלב ההרכבה (אחרי הבנת הפריט והמחקר)

בשלב זה אין תמונות. קיבלת: את מה שזוהה בתמונות (כולל מפת התמונות, הממצאים f1.. והאזורים לתקריב c1..), את הנתונים המקוריים, טיוטת כותרת ותיאור, ואת ממצאי המחקר. הממצאים מהתמונות מהימנים לגבי העותק שלפנינו יותר מכל מקור חיצוני.

סדר העבודה: היילייט מרכזי ומשניים -> כותרת ותיאור -> קטגוריות -> הערכת שווי -> גלריה -> תקריבים -> עיצוב.

## תוכן
- כל כללי הכתיבה שלעיל תקפים. הכותרת מתחילה במאפיין החשוב והייחודי כשקיים כזה, ולא בהכרח בשם הספר.
- אל תמציא ואל תהפוך השערה לעובדה. מידע על עותק אחר אינו על העותק שלנו. טענה שנשענת על מקור חיצוני - רשום ב-claims עם מזהי המקורות.

## קטגוריות
- בחר רק מהרשימות שניתנו: קטגוריה ראשית אחת (primary), משניות רק כשבאמת מתאימות, ומאפיינים (attributes) רק כשהם מבוססים בממצאים.

## הערכת שווי
- רק על בסיס מכירות שנמכרו בפועל (מחיר פטיש / כולל עמלה) מהנתונים שקיבלת. מחיר פתיחה אינו מחיר מכירה. אין להשוות עותק רגיל לעותק עם חתימה / הקדשה / ייחוס בלי להתאים.
- כשאין מספיק מידע: low, high, mid, opening = null ו-warning שמסביר זאת. לעולם אל תמציא מספר.
- opening הוא המלצה למחיר פתיחה (לא יותר מ-low).

## גלריה
- כללית כ-TARGET תמונות (אפשר יותר אם דרוש להמחשת ממצאים או מצב). כלול כריכה, שער, עמוד פנימי מייצג, וכל ממצא חשוב וכל פגם מהותי. אל תכלול כפילויות או תמונות מטושטשות שאינן מוסיפות.
- לכל טענה חזותית חשובה בתיאור חייבת להיות תמונה שמוכיחה אותה. אם אין - רשום אותה ב-missingEvidence ואל תציג תמונה שאינה מוכיחה.

## תקריבים
- בחר מתוך c1.. בלבד: forGallery = ראוי להצגה בגלריה, forDesign = ראוי להגדלה בתמונת השער.

## עיצוב
- copy: רק טקסטים שמופיעים בכותרת או בתיאור שכתבת עכשיו, ולכל ערך quotes עם הציטוט המדויק. אין badge בלי שהתיאור קובע זאת כעובדה.
- magnify: כשהממצא המרכזי הוא חתימה / חותמת / הקדשה / הגהה ויש לו תקריב טוב - הגדל אותו תמיד. חתימה ארוכה: shape = rect או oval, לא circle.
- needed = false כשאין מה להבליט והתמונה הרגילה עדיפה.`;

export interface CompositionInput {
  context: unknown;
  result: AnalysisResult;
  facts: ReturnType<typeof visualFacts>;
  researchBlock: string;
  comparablesBlock: string;
  c: CompositionContext;
  categoryHint?: string | null;
}

export function compositionUserText(i: CompositionInput): string {
  const found = Object.fromEntries(Object.entries(i.result.fields).filter(([, v]) => v.status === "found" && v.value).map(([k, v]) => [k, v.value]));
  const lines = [
    "# נתוני הפריט המקוריים",
    "```json",
    JSON.stringify(i.context, null, 2),
    "```",
    "",
    "# מה זוהה בתמונות",
    "```json",
    JSON.stringify({ itemType: i.result.itemType.value, summary: i.result.identification.summary, fields: found, highlight: i.result.catalogHighlight, manuscript: i.result.manuscriptAnalysis?.isManuscript ? { kind: i.result.manuscriptAnalysis.kind, attributionLevel: i.result.manuscriptAnalysis.attributionLevel, transcription: i.result.manuscriptAnalysis.transcription?.slice(0, 4000) } : null }, null, 2),
    "```",
    "",
    "# ממצאים",
    ...i.facts.findings.map((f) => `${f.key} [${f.importance}] ${f.kind} (${f.reading}): ${[f.transcription, f.attribution, f.significance].filter(Boolean).join(" | ")} · תמונות: ${f.imageIds.join(", ") || "-"}`),
    "",
    "# מפת התמונות",
    ...i.facts.images.map((m) => `${m.id} ${m.category} · ${m.role ?? "?"} · איכות ${m.quality}${m.duplicateOf ? ` · כפילות של ${m.duplicateOf}` : ""}: ${m.shows}`),
    "",
    "# אזורים לתקריב",
    ...(i.facts.crops.length ? i.facts.crops.map((c) => `${c.key} בתמונה ${c.imageId} · ${c.kind}${c.findingKey ? ` · ממצא ${c.findingKey}` : ""}${c.caption ? `: ${c.caption}` : ""} · ביטחון ${c.confidence} · גודל ${Math.round(c.box.w * 100)}%x${Math.round(c.box.h * 100)}%`) : ["אין"]),
    "",
    "# טיוטה",
    `כותרת: ${i.result.catalog.headline ?? ""}`,
    "תיאור:",
    i.result.catalog.description ?? "",
    "",
    i.researchBlock,
    "",
    i.comparablesBlock,
    "",
    "# רשימות ומדיניות",
    `קטגוריות: ${i.c.categories.join(" | ")}`,
    `מאפיינים: ${i.c.attributes.join(" | ")}`,
    i.categoryHint ? `רמז לקטגוריה: ${i.categoryHint}` : "",
    `מטבע ההערכה: ${i.c.currency}`,
    `TARGET הגלריה: ${i.c.gallery.targetMin}-${i.c.gallery.targetMax} תמונות.`,
    i.c.gallery.policy ? `מדיניות בחירת תמונות: ${i.c.gallery.policy}` : "",
    `משפחות עיצוב אפשריות: ${i.c.families.join(", ")}`,
    i.c.designWanted ? "" : "לפי המדיניות לא נדרש עיצוב מיוחד לפריט זה אלא אם הוא יוצא דופן.",
    "",
    "כתוב את כל ההסברים והתוכן בעברית. החזר JSON בלבד לפי הסכמה.",
  ];
  return lines.filter((l) => l !== null).join("\n");
}

/* ───────────── the answer ───────────── */

const ns = z.string().nullable().optional().transform((v) => v?.trim() || null);
const list = z.array(z.string()).default([]);

export const compositionZ = z.object({
  highlight: z.object({ main: ns, reason: ns, verified: z.boolean().default(false), secondary: list, imageIds: list }).default({ main: null, reason: null, verified: false, secondary: [], imageIds: [] }),
  headline: ns,
  description: ns,
  conditionNotes: ns,
  boldPhrases: list,
  claims: z.array(z.object({ claim: z.string(), sourceIds: z.array(z.string()), scope: z.enum(["work", "edition", "copy"]) })).default([]),
  contradictions: list,
  requiresReview: z.array(z.object({ field: z.string(), reason: z.string() })).default([]),
  categories: z.object({ primary: ns, secondary: list, attributes: list, confidence: z.enum(CONFIDENCES).nullish() }),
  valuation: z.object({ low: z.number().nullable(), high: z.number().nullable(), mid: z.number().nullable(), opening: z.number().nullable(), confidence: z.enum(CONFIDENCES).nullable(), rationale: ns, warning: ns, factorsUp: list, factorsDown: list }),
  gallery: z.object({ images: z.array(z.object({ id: z.string(), reason: z.string(), evidenceFor: list })), main: ns, missingEvidence: list }),
  crops: z.array(z.object({ key: z.string(), forGallery: z.boolean(), forDesign: z.boolean(), caption: ns })).default([]),
  design: z.object({
    needed: z.boolean(),
    family: z.string(),
    reason: ns,
    mainImages: list,
    magnify: z.array(z.object({ key: z.string(), shape: z.enum(MAGNIFIER_SHAPES), captionHe: ns, captionEn: ns, quote: ns })).default([]),
    copy: designCopySchema.omit({ captions: true, quotes: true }).extend({ quotes: z.record(z.string(), z.string().nullable()).default({}) }),
  }),
});
export type Composition = z.infer<typeof compositionZ>;

export interface GalleryPick {
  /** image id or crop key */
  ref: string;
  reason: string;
  evidenceFor: string[];
}

export interface GuardedGallery {
  items: GalleryPick[];
  main: string | null;
  missingEvidence: string[];
}

const MUST_ROLES: ImageRole[] = ["cover", "title_page"];

/**
 * The gallery as the server accepts it: only existing pictures and close-ups, no duplicates, the cover and title page
 * present, and every important finding that has a picture represented by one of its pictures (added when the model
 * left it out). A claim with no picture is listed, never "proved" by an unrelated one.
 */
export function guardGallery(answer: Composition["gallery"], facts: ReturnType<typeof visualFacts>, cropKeys: Set<string>): GuardedGallery {
  const images = new Map(facts.images.map((i) => [i.id, i]));
  const cropByKey = new Map(facts.crops.map((c) => [c.key, c]));
  const picked = new Map<string, GalleryPick>();
  // the same view twice, whichever of the two was named first
  const isDuplicate = (id: string) => {
    const d = images.get(id)?.duplicateOf;
    return (!!d && picked.has(d)) || [...picked.keys()].some((p) => images.get(p)?.duplicateOf === id);
  };
  for (const g of answer.images) {
    const ok = images.has(g.id) || (cropKeys.has(g.id) && cropByKey.has(g.id));
    if (!ok || picked.has(g.id) || isDuplicate(g.id)) continue;
    picked.set(g.id, { ref: g.id, reason: g.reason.slice(0, 300), evidenceFor: g.evidenceFor.slice(0, 10) });
  }
  const bestOf = (ids: string[]) => ids.map((id) => images.get(id)).filter((x) => !!x).sort((a, b) => rank(a!.quality) - rank(b!.quality))[0]?.id ?? null;
  for (const role of MUST_ROLES) {
    const candidates = facts.images.filter((i) => i.role === role && !i.duplicateOf);
    if (candidates.length && !candidates.some((c) => picked.has(c.id))) {
      const id = bestOf(candidates.map((c) => c.id))!;
      picked.set(id, { ref: id, reason: role === "cover" ? "כריכה - נוספה אוטומטית" : "דף שער - נוסף אוטומטית", evidenceFor: [] });
    }
  }
  const missing = [...answer.missingEvidence.map((m) => m.slice(0, 300))];
  for (const f of facts.findings) {
    if (f.importance === "minor") continue;
    const crops = facts.crops.filter((c) => c.findingKey === f.key);
    const shown = f.imageIds.some((id) => picked.has(id)) || crops.some((c) => picked.has(c.key)) || [...picked.values()].some((p) => p.evidenceFor.includes(f.key) && (f.imageIds.includes(p.ref) || crops.some((c) => c.key === p.ref)));
    if (shown) {
      for (const p of picked.values()) if ((f.imageIds.includes(p.ref) || crops.some((c) => c.key === p.ref)) && !p.evidenceFor.includes(f.key)) p.evidenceFor.push(f.key);
      continue;
    }
    const id = bestOf(f.imageIds);
    if (id) picked.set(id, { ref: id, reason: `נוספה כראיה לממצא ${f.key}`, evidenceFor: [f.key] });
    else missing.push(`אין תמונה שמוכיחה את הממצא ${f.key}${f.transcription ? ` (${f.transcription.slice(0, 60)})` : ""}`);
  }
  const items = [...picked.values()];
  const mainOk = answer.main && picked.has(answer.main) && images.has(answer.main) ? answer.main : null;
  const fallback = items.find((p) => images.get(p.ref)?.role === "title_page")?.ref ?? items.find((p) => images.has(p.ref))?.ref ?? null;
  return { items, main: mainOk ?? fallback, missingEvidence: [...new Set(missing)].slice(0, 12) };
}
const rank = (q: ImageFact["quality"]) => (q === "good" ? 0 : q === "acceptable" ? 1 : 2);

/** Only category names of the organization's lists; the primary is never also a secondary. */
export function guardCategories(a: Composition["categories"], c: Pick<CompositionContext, "categories" | "attributes">) {
  const primary = a.primary && c.categories.includes(a.primary) ? a.primary : null;
  const secondary = [...new Set(a.secondary.filter((x) => c.categories.includes(x) && x !== primary))].slice(0, 4);
  const attributes = [...new Set(a.attributes.filter((x) => c.attributes.includes(x)))].slice(0, 8);
  return { primary: primary ?? secondary.shift() ?? null, secondary, attributes, confidence: a.confidence ?? "low" };
}

export const cropKindLabel: Record<CropKind, string> = { title_page: "דף שער", signature: "חתימה", stamp: "חותמת", dedication: "הקדשה", gloss: "הגהה בכתב יד", binding: "כריכה", damage: "פגם", illustration: "איור", other: "פרט" };
export { CROP_KINDS };
