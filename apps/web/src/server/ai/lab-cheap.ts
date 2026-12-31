import "server-only";
import sharp from "sharp";
import { z } from "zod";
import { log } from "../log";
import { computeCost } from "./pricing";
import { parseAnswer } from "./schema";
import { cropOf } from "./lab-run";
import { LAB_SEARCH_PRICE_USD } from "./lab-research";
import { scanForOwners } from "./lab-scan";
import { ClaudeProvider } from "./providers/claude";
import { GeminiProvider } from "./providers/gemini";
import type { ProviderImage, ProviderRequest, ProviderResponse } from "./providers/types";

/*
 * The experiment's economical route. Gemini reads all the pages once and boxes the handwriting; the flyleaves and title
 * pages are searched again piece by piece for owners' names (lab-scan.ts); only the cut-outs and those pieces go to
 * Claude, which also researches the book and the names on the web; the model the system writes with today writes from what was found. What the
 * engines could not read for sure is handed to a person with its cut-out: the route stops there: the person's answers are
 * researched on the web and only then is the text written, without sending a single photo a second time.
 */

// handwriting is read by the expert model; research and editing go to the half-price one
const HELPER = "claude-sonnet-5-6";
const PLACES_FOR_EXPERT = 16;
const PAD_X = 0.07;
const PAD_Y = 0.04;

const str = { type: "string" };
const num = { type: "number" };
const list = (items: unknown) => ({ type: "array", items });
const object = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

const READ_SCHEMA = object({
  books: list(object({ title: str, author: str, place: str, year: str, printer: str, note: str })),
  places: list(object({ imageId: str, kind: { type: "string", enum: ["ownership", "record", "gloss", "other"] }, x: num, y: num, w: num, h: num, reading: str })),
  condition: str,
  missing: str,
  flyleaves: list(str),
});
const EXPERT_SCHEMA = object({
  places: list(object({ crop: num, type: str, text: str, sure: { type: "boolean" } })),
  ideas: str,
  checklist: list(object({ point: str, options: list(str), crop: num, box: list(num) })),
});
const ASK_SCHEMA = object({ keep: list(num), extra: list(object({ point: str, options: list(str) })), angles: list(str) });
const askZ = z.object({ keep: z.array(z.number()).default([]), extra: z.array(z.object({ point: z.string(), options: z.array(z.string()).default([]) })).default([]), angles: z.array(z.string()).default([]) });
const REVIEW_SCHEMA = object({ headline: str, notes: list(str) });
const WRITE_SCHEMA = object({ headline: str, description: str, boldPhrases: list(str) });

const bookZ = z.object({ title: z.string(), author: z.string(), place: z.string(), year: z.string(), printer: z.string(), note: z.string() });
const placeZ = z.object({ imageId: z.string(), kind: z.string(), x: z.number(), y: z.number(), w: z.number(), h: z.number(), reading: z.string() });
const readZ = z.object({ books: z.array(bookZ).default([]), places: z.array(placeZ).default([]), condition: z.string().default(""), missing: z.string().default(""), flyleaves: z.array(z.string()).default([]) });
const expertZ = z.object({
  places: z.array(z.object({ crop: z.number(), type: z.string(), text: z.string(), sure: z.boolean() })).default([]),
  ideas: z.string().default(""),
  checklist: z.array(z.object({ point: z.string(), options: z.array(z.string()).default([]), crop: z.number(), box: z.array(z.number()).default([]) })).default([]),
});
const reviewZ = z.object({ headline: z.string(), notes: z.array(z.string()).default([]) });
const writeZ = z.object({ headline: z.string(), description: z.string(), boldPhrases: z.array(z.string()).default([]) });

/** what the text is written from; kept with the result so it can be written again without the photos */
export interface CheapMaterials {
  context: string;
  books: z.infer<typeof bookZ>[];
  places: z.infer<typeof expertZ>["places"];
  ideas: string;
  web: string;
  condition: string;
  /** what the chief editor asked to correct in the draft */
  notes?: string[];
  /** what a person read in the photos and confirmed */
  confirmed?: Answer[];
  /** questions a person looked at and could not read: the guess behind them must not be written */
  unread?: string[];
  /** what a person said is the most interesting thing about this copy */
  focus?: string;
}
export interface Answer {
  point: string;
  text: string;
}
export interface CheapQuestion {
  point: string;
  /** the engine's possible readings, best first */
  options: string[];
  /** JPEG, base64: the cut-out the question is about */
  image: string | null;
}
export interface CheapPart {
  step: string;
  usd: number;
}
export interface CheapImage {
  id: string;
  label: string;
  data: Buffer;
  mime: ProviderImage["mime"];
  width: number;
  height: number;
  sourceKey: string;
  rotation: number;
  zoomBox: { x: number; y: number; w: number; h: number } | null;
}
export interface CheapSettings {
  geminiKey: string;
  anthropicKey: string;
  geminiUrl: string;
  readerModel: string;
  expertModel: string;
  writerModel: string;
  /** the instructions and style examples the system writes with today */
  writerInstructions: string;
}
export interface CheapText {
  headline: string;
  description: string;
  boldPhrases: string[];
}

// the price is looked up by the model that was asked for: the one reported back can carry a version suffix with no price
const usdOf = (model: string, usage: ProviderResponse["usage"]) => computeCost(model, usage, { usageReported: !!usage }).costUsd ?? 0;
const request = (name: string, schema: unknown, instructions: string, userText: string, images: ProviderImage[] = []): ProviderRequest => ({
  instructions,
  cacheKey: `avot-cheap-${name}`,
  userText,
  images,
  schemaName: name,
  schema: schema as Record<string, unknown>,
  maxOutputTokens: 32_000,
  timeoutMs: 10 * 60 * 1000,
  inlineBytes: 18 * 1024 * 1024,
});

const SEARCHES = 5;
/** only about what the person has just confirmed */
const FOLLOW_UP_SEARCHES = 3;

async function search(s: CheapSettings, userText: string, maxSearches = SEARCHES) {
  try {
    const found = await new ClaudeProvider(HELPER, s.anthropicKey).search({ instructions: "אתה חוקר ביבליוגרפיה ויודאיקה. אתה מדווח רק מה שמצאת במקורות.", userText: `${userText}\n\nעליך להפעיל את כלי החיפוש. אל תענה מהזיכרון.`, maxSearches, maxOutputTokens: 24_000, timeoutMs: 10 * 60 * 1000 });
    const usd = usdOf(HELPER, found.usage) + found.searches * LAB_SEARCH_PRICE_USD.claude;
    // an answer without a single search is from memory: not used
    return { text: found.searches ? found.text : "", usd };
  } catch (err) {
    log.warn("cheap route search failed", { err });
    return { text: "", usd: 0 };
  }
}

/** the structured answer closes a string at an unescaped quote mark: the text then ends in the middle of a sentence */
const looksCut = (t: CheapText) => t.description.length < 300 || !/[.!?:"'׳״”)]\s*$/.test(t.description);

const humanWord = (m: CheapMaterials) =>
  [
    m.focus ? `\n\n## העורך קבע מה הכי מעניין בעותק הזה\n${m.focus}\nהכותרת והפתיחה נפתחות בזה.` : "",
    m.unread?.length ? `\n\n## העורך נשאל ולא ידע או לא הצליח לקרוא\n${m.unread.map((u) => `- ${u}`).join("\n")}\nאל תכתוב שם, מילה או קשר שנשענים על ניחוש בעניינים האלה.` : "",
  ].join("");

export async function writeCheapText(s: CheapSettings, m: CheapMaterials) {
  const confirmed = m.confirmed ?? [];
  const checked = confirmed.length
    ? `\n\n## אדם בדק בצילום ואישר\n${confirmed.map((c) => `- ${c.point} -> ${c.text}`).join("\n")}\nאלה עובדות ודאיות. הן גוברות על כל קריאה אחרת למטה (גם על שם שסומן בספק), נכתבות בלי הסתייגות, ואם הן משנות את עיקר הפריט - הכותרת והפתיחה נפתחות בהן.`
    : "";
  const userText = `# משימת כתיבה
${m.context}

אין תמונות: כתוב מהממצאים שלמטה. כותרת ותיאור בסגנון דוגמאות הכתיבה, 180-300 מילים, בטון בטוח ומוכר.
- מה מוכר, לפי הסדר: אדם הקשור לעותק הזה (בבעלות, בחתימה, או לפי מה שכותב רישום מספר על עצמו); מה שיש רק בעותק הזה (כל רישום בכתב יד שמוסר ידיעה); מה שמיוחד במהדורה; ואחר כך פרטי הדפוס. הכותרת (עד 12 מילים, ואחריה שם הספר או הכרך) והפסקה הראשונה פותחות בדבר החשוב ביותר שנמצא. אדם ידוע נקרא בכותרת גם בשם שבו הוא מוכר לקונים.
- כל ממצא שמלמד את הקונה משהו על העותק, על בעליו או על המהדורה - נכנס. כתיבה שאינה מלמדת דבר - לא נזכרת.
- ודאות: מה שנקרא בבירור - בלי הסתייגות. מה שמסופק (קריאה [?], sure=false, זיהוי לפי הרשת) נכתב רק אם הוא מכריע את ערך הפריט, ועם "ככל הנראה" אחד.
- בעלים, חותם ומקדיש: השם המלא כפי שנקרא, עם שם האב, המשפחה והמקום. חלק שנקרא בספק נכתב עם "ככל הנראה" ואינו מושמט; מה שלא נקרא כלל אינו מנוחש.
- המחבר הוא מי שנדפס בשער, או מי שהחקירה אימתה. שם שבחתימה, בהקדמה או ברישום אינו המחבר בלי אימות.
- עובדה על החיבור או המהדורה שהחקירה מצאה במקור (מהדורה ראשונה, מי הוציא לאור, מה מייחד אותה) היא ממצא לכל דבר.
- מה שרישום אומר על כותבו (קרבה, תפקיד, מקום) הוא ממצא: כתוב וצטט. כשיש ברישומים כמה אנשים הקשורים זה לזה - כתוב את הקשר.
- רק מה שבממצאים. לא לשער היכן בספר נמצא רישום, מי כתב אותו, מתי, או למה הוא קשור.
- ציטוט מועתק מילה במילה, רק מהחלק הרצוף שנקרא, בלי סוגריים ובלי [?].
- בלי משפטי מילוי, בלי טעויות דפוס ובלי הערות פנימיות. שמות כפי שהם ברשימת הספרים. כל חיבור בכרך - עם מקום ושנת הדפוס שלו, ומה שנדפס בו לראשונה אם זה בממצאים.
- זה טקסט מכירה לקונה, לא דוח מחקר: לא כותבים מה לא נמצא, לא אומת, לא נקבע או לא צולם, ולא מנמקים ספקות. עובדה מסופקת - "ככל הנראה" אחד, או שאינה נכתבת. בלי סוגריים מרובעים.
- כשאין שער בצילומים: מקום, שנה ומהדורה שמקורם בחקירה נכתבים רק עם "ככל הנראה", ו"מהדורה ראשונה" אינה נכתבת.
- שם שנקרא בכתב יד קשה ודומה לשם שבחותמת או ברישום אחר אינו ראיה לקרבה ביניהם: קרבה כותבים רק כשהיא כתובה במפורש.
- מה שמקורו בפורום או באתר של תוכן משתמשים אינו נכתב כעובדה.
- מי שליקט, ערך, הוסיף פירוש או הוציא לאור את המהדורה - משפט או שניים עליו, אם החקירה מצאה.
- בראשי תיבות השתמש בגרשיים העבריים (״) ולא במירכאות.
- פסקה אחרונה: מצב, בסגנון קטלוג ובעד 30 מילים, רק מתוך "תיאור המצב" (כתמים, קרעים, כריכה).${checked}

## הספרים בכרך
${JSON.stringify(m.books)}

## כתב יד וחותמות
${JSON.stringify(m.places)}

## מה מעניין
${m.ideas}

## מהרשת
${m.web}

## תיאור המצב
${m.condition}${m.notes?.length ? `\n\n## הערות העורך הראשי - לתקן לפיהן\n${m.notes.map((n) => `- ${n}`).join("\n")}` : ""}${humanWord(m)}`;
  const writer = new GeminiProvider(s.writerModel, s.geminiKey, s.geminiUrl, "high");
  let usd = 0;
  let text: CheapText = { headline: "", description: "", boldPhrases: [] };
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await writer.generate(request("cheap_write", WRITE_SCHEMA, s.writerInstructions, userText));
    usd += usdOf(s.writerModel, res.usage);
    const answer = parseAnswer(res.text, writeZ) as CheapText;
    if (answer.description.length > text.description.length) text = answer;
    if (!looksCut(answer)) break;
  }
  const quotes = (t: string) => t.replace(/״/g, '"');
  return { text: { headline: quotes(text.headline), description: quotes(text.description), boldPhrases: text.boldPhrases.map(quotes) }, usd };
}

export type Cut = { crop: number; image: Buffer };
const asImage = async (c: Cut): Promise<ProviderImage> => {
  const m = await sharp(c.image).metadata();
  return { id: `cut-${c.crop}`, label: `קטע ${c.crop}`, data: c.image, mime: "image/jpeg", detail: "high", width: m.width ?? 0, height: m.height ?? 0 };
};

async function reviewText(s: CheapSettings, m: CheapMaterials, draft: CheapText, cuts: Cut[]) {
  try {
    const res = await new ClaudeProvider(HELPER, s.anthropicKey, "high").generate(
      request(
        "cheap_review",
        REVIEW_SCHEMA,
        `אתה העורך הראשי של קטלוג מכירות ספרים. כך נכתבים הקטלוגים שלנו:\n${s.writerInstructions}`,
        `לפניך טיוטה, כל הממצאים, וקטעי הצילום של רישומי הבעלות.\n- headline: כותרת אחת. היא נפתחת במה שמייחד את העותק או המהדורה הזאת לעומת עותקים אחרים של אותו ספר, מה שיגרום לאספן לעצור: רישום, בעלים, חתימה, כתב יד, מהדורה ראשונה, מסורת מיוחדת. לא בהכרח שם המחבר. עד 12 מילים, ואחריה שם הספר. בלי לטעון יותר ממה שידוע.\n- notes: הכתבה היא טקסט מכירה לקונה ולא דוח מחקר. תיקון של טענה שאינה מבוססת הוא מחיקה שלה או "ככל הנראה" אחד, ולעולם לא הוספת הסבר, הסתייגות או אמירה על מה שלא נמצא, לא אומת או לא צולם. הערה על משפט כזה בטיוטה: למחוק אותו. רק תיקונים ממשיים לגוף הכתבה: טענה בלי בסיס בממצאים; השערה או מידע מפורום שנכתבו כעובדה; ממצא חשוב שהושמט; שם או מקום ברישום שלפי הצילום והחקירה צריך להיקרא אחרת (כתוב מה); משפט מילוי או פרט שאינו מלמד את הקונה. אם אין - רשימה ריקה.\n\n## הטיוטה\n${draft.headline}\n${draft.description}\n\n## הממצאים\n${JSON.stringify({ books: m.books, places: m.places, ideas: m.ideas, condition: m.condition })}${m.confirmed?.length ? `\n\n## אדם בדק בצילום ואישר (עובדות ודאיות)\n${m.confirmed.map((c) => `- ${c.point} -> ${c.text}`).join("\n")}` : ""}${humanWord(m)}\n\n## מהרשת\n${m.web}`,
        await Promise.all(cuts.map(asImage)),
      ),
    );
    const answer = parseAnswer(res.text, reviewZ);
    return { headline: answer.headline, notes: answer.notes, usd: usdOf(HELPER, res.usage) };
  } catch (err) {
    log.warn("cheap route review failed", { err });
    return { headline: "", notes: [] as string[], usd: 0 };
  }
}

/** draft, the chief editor's headline and remarks, and a second writing when there are remarks */
export async function editedText(s: CheapSettings, materials: CheapMaterials, cuts: Cut[]) {
  const draft = await writeCheapText(s, materials);
  const parts: CheapPart[] = [{ step: "כתיבה", usd: draft.usd }];
  const review = await reviewText(s, materials, draft.text, cuts);
  parts.push({ step: "קלוד עורך ראשי: כותרת והערות", usd: review.usd });
  let text = draft.text;
  const next = { ...materials, notes: review.notes };
  if (review.notes.length) {
    const again = await writeCheapText(s, next);
    parts.push({ step: "כתיבה לפי ההערות", usd: again.usd });
    text = again.text;
  }
  if (review.headline) text = { ...text, headline: review.headline };
  return { text, materials: next, parts };
}

/** everything up to the writing: reading, the handwriting, research, and what to ask the person */
export async function prepareCheapRoute(s: CheapSettings, context: string, imageList: string, images: CheapImage[], load: (key: string) => Promise<Buffer>) {
  const parts: CheapPart[] = [];

  const readRes = await new GeminiProvider(s.readerModel, s.geminiKey, s.geminiUrl, "medium").generate(
    request(
      "cheap_read",
      READ_SCHEMA,
      "אתה מקטלג ספרים עבריים ויודאיקה. אתה רק אוסף ממצאים מהצילומים, בלי לכתוב כתבה.",
      `${imageList}\n\nעבור על כל תמונה, עמוד אחר עמוד.\n1. books: כל חיבור בכרך לפי שערו: שם, מחבר, מקום, שנה, מדפיס כפי שנדפסו, ופרט מיוחד (הסכמות, מהדורה ראשונה, מה לפי השער או ההקדמה נדפס כאן לראשונה, וכל אמרה, סיפור או המלצה שנדפסו בשער).\n2. places: כל מקום עם כתב יד או חותמת, עד 24, החשובים קודם (בעלות, חתימה, הקדשה, רישום היסטורי, הגהה). kind=record לרישום שמוסר ידיעה - משהו שקרה, תאריך, או עדות של הכותב - גם כשאינו על בעלות; רישום כזה יכול להיות בכל מקום פנוי בספר, ואסור להחמיץ אף אחד. חפש במפורש גם בשוליים, לאורך הקפל שבין העמודים, כתב אנכי או הפוך, בראש השער ובדפי המגן. x,y,w,h שברים 0..1 של התמונה, סביב כל הכתב כולל כל שורותיו. אותו טקסט פעם אחת. reading = תמלול המילים עצמן, לא תיאור של הרישום. הגהה למדנית בשוליים או בתחתית עמוד היא ממצא חשוב: אל תדלג עליה.\n3. condition: פסקת מצב קטלוגית קצרה שמתחילה ב"מצב".\n4. missing: דפים חסרים שהצילומים מוכיחים: כשהדף שאחרי השער או תחילת חיבור מצולם ומספרו אינו הראשון, כשחסר שער, או כשהטקסט קטוע בסוף - כתוב מה חסר. דפים שלא צולמו אינם חסרים. אם אי אפשר לדעת - ריק. בדוק את מספר הדף בכל תחילת חיבור.\n5. flyleaves: מזהי התמונות שבהן דף מגן, דף ריק, פנים הכריכה או שער עם כתב יד או חותמת, עד 6, העמוסות בכתב קודם.`,
      images.map((i) => ({ id: i.id, label: i.label, data: i.data, mime: i.mime, detail: "high" as const, width: i.width, height: i.height })),
    ),
  );
  const read = parseAnswer(readRes.text, readZ);
  parts.push({ step: "ג'ימיני קורא את כל הדפים", usd: usdOf(s.readerModel, readRes.usage) });

  const cuts: ProviderImage[] = [];
  const shown: Buffer[] = [];
  const firstReadings: string[] = [];
  const add = (label: string, data: Buffer, width: number, height: number) => cuts.push({ id: `cut-${cuts.length + 1}`, label, data, mime: "image/jpeg", detail: "high", width, height });
  // the flyleaves and title pages again, piece by piece: a faded owner's line disappears on a whole page
  const written_on = [...read.flyleaves, ...read.places.filter((p) => p.kind === "ownership").map((p) => p.imageId)];
  const pages = [...new Set(written_on)].flatMap((id) => images.filter((i) => i.id === id && !i.zoomBox));
  const deep = new ClaudeProvider(s.expertModel, s.anthropicKey, "medium");
  const scan = await scanForOwners((req) => deep.generate(req), pages, load);
  if (scan.usages.length) parts.push({ step: "קלוד מחפש רישומי בעלות דהויים בדפי המגן", usd: scan.usages.reduce((sum, u) => sum + usdOf(s.expertModel, u), 0) });
  // historical records and owners first; an owner's line on a page that was searched piece by piece is already there.
  // the reader's boxes are tight or slightly off, so the writing gets room around it
  const rank = (k: string) => (k === "record" ? 0 : k === "ownership" ? 1 : 2);
  const covered = new Set(scan.tiles.map((t) => t.imageId));
  const picks = read.places
    .filter((p) => !(p.kind === "ownership" && covered.has(p.imageId)))
    .sort((a, b) => rank(a.kind) - rank(b.kind))
    .slice(0, PLACES_FOR_EXPERT);
  for (const p of picks) {
    const img = images.find((i) => i.id === p.imageId);
    if (!img) continue;
    const z = img.zoomBox;
    const box = z ? { x: z.x + p.x * z.w, y: z.y + p.y * z.h, w: p.w * z.w, h: p.h * z.h } : { x: p.x, y: p.y, w: p.w, h: p.h };
    const x = Math.max(0, box.x - PAD_X);
    const y = Math.max(0, box.y - PAD_Y);
    const source = await load(img.sourceKey);
    const cut = await cropOf(source, img.rotation, { x, y, w: Math.min(1 - x, box.w + 2 * PAD_X), h: Math.min(1 - y, box.h + 2 * PAD_Y) });
    if (!cut) continue;
    shown.push(cut.data);
    const n = shown.length;
    firstReadings.push(`קטע ${n}: ${p.reading}`);
    add(`קטע ${n}`, cut.data, cut.info.width, cut.info.height);
    if (box.h > box.w * 3) {
      // writing that runs down the page (along the fold) cannot be read sideways: it is sent turned both ways
      for (const turn of [90, 270]) add(`קטע ${n}, מסובב (כתב לאורך)`, await sharp(cut.data).rotate(turn).jpeg({ quality: 92 }).toBuffer(), cut.info.height, cut.info.width);
    } else if (p.kind === "ownership") {
      // ownership decides the price: the same place again, cut tight so the writing is large, with stronger contrast
      const near = await cropOf(source, img.rotation, box);
      if (near) add(`קטע ${n}, מקרוב ובניגוד מוגבר`, await sharp(near.data).resize({ width: 2000, height: 2000, fit: "inside" }).grayscale().normalize().sharpen({ sigma: 1.2 }).jpeg({ quality: 92 }).toBuffer(), near.info.width, near.info.height);
    }
  }

  const scanned = scan.tiles.map((t) => {
    shown.push(t.data);
    add(`קטע ${shown.length}, רבע דף`, t.data, t.width, t.height);
    return `קטע ${shown.length}: ${t.found.map((f) => f.text).join(" | ")}`;
  });

  let expert: z.infer<typeof expertZ> = { places: [], ideas: "", checklist: [] };
  if (shown.length) {
    const res = await new ClaudeProvider(s.expertModel, s.anthropicKey, "high").generate(
      request(
        "cheap_expert",
        EXPERT_SCHEMA,
        "אתה מומחה בקריאת כתב יד עברי, חתימות, חותמות ורישומי בעלות.",
        `הספרים בכרך: ${read.books.map((b) => `${b.title} (${b.place} ${b.year})`).join("; ")}\n\nאלה קטעים מהצילום המקורי. רישומי בעלות הם החשובים ביותר: קרא אותם אות באות, כולל כתב דהוי ודק, שם אחרי שם.\n- places: לכל קטע, תמלל (מילה מסופקת [?]), ואמור מה הוא (בעלות, חתימה, חותמת, הקדשה, הגהה, רישום סתמי). sure=true רק כשכל השמות נקראו בבירור.\n- ideas: מה מעניין כאן לקונה ולמה (קשרי משפחה, אדם ידוע, רישום היסטורי). רק ממה שקראת; השערה סמן כהשערה.\n- checklist: שאלות לאדם שמסתכל באותו צילום. ברירת המחדל היא אפס. שואלים רק כשבלי התשובה הכתבה תחמיץ או תשבש דבר שמשנה את ערך הפריט (בעלים, חתימה, הקדשה, רישום היסטורי שלא נקראו בבירור). שאלה אחת כשיש ספק אחד; לעולם לא כדי למלא, ועד 4. רק מה שאפשר לענות עליו מתוך הכתוב (שם, מילה, מקום, שנה) - לא שאלות על זהות, קרבה או ידע שאינו כתוב בקטע. options = עד 3 קריאות אפשריות, הטובה ראשונה, כל אחת הטקסט עצמו בלבד בלי הסבר; אם אין לך קריאה - ריק. crop = מספר הקטע; box = [שמאל, עליון, ימין, תחתון] בתוך אותו קטע, בסולם 0..1000, סביב השורה שעליה השאלה בלבד.\n\n\nקריאה ראשונית של אחר (אולי שגויה):\n${firstReadings.join("\n")}${scanned.length ? `\n\nקריאת רישומי הבעלות מרבעי הדפים (קרובים יותר מהקטעים האחרים, אבל ודא בעצמך בתמונה):\n${scanned.join("\n")}` : ""}`,
        cuts,
      ),
    );
    expert = parseAnswer(res.text, expertZ);
    parts.push({ step: "קלוד קורא את קטעי כתב היד", usd: usdOf(s.expertModel, res.usage) });
  }

  const web = await search(s, `לפניך ספר עברי ישן שעומד למכירה: החיבורים שבו והרישומים שבעותק. חקור ברשת את שני הדברים, בעד ${SEARCHES} חיפושים, וכתוב בקצרה רק מה שמצאת ומתאים בוודאות, עם המקור.\n1. כל חיבור: מי המחבר (ובמיוחד כשאין שער או שפרט חסר), איזו מהדורה זו, מי הוציא אותה לאור, האם היא הראשונה, ומה מייחד אותה או את מחברה בעיני אספנים.\n2. האנשים וההפניות שברישומים. רישום שחסר בו פרט מזהה - נסה להשלים אותו לפי מה שכן נקרא (שם, תואר, מקום, קרוב משפחה), ובדוק אם יש קשר בין האנשים, וביניהם לבין החיבור.\n3. כל מי שתרם למהדורה (מלקט, מפרש, מגיה, מוציא לאור): מי היה, בקצרה.\nליד כל ממצא ציין אם המקור הוא קטלוג, ספרייה או מחקר, או פורום ותוכן משתמשים.\n\nספרים: ${JSON.stringify(read.books)}\nרישומים: ${JSON.stringify(expert.places)}\nרעיונות: ${expert.ideas}`);
  parts.push({ step: "קלוד חוקר ברשת", usd: web.usd });

  const materials: CheapMaterials = { context, books: read.books, places: expert.places, ideas: expert.ideas, web: web.text, condition: [read.missing, read.condition].filter(Boolean).join(" ") };

  const drafted = expert.checklist.slice(0, 4);
  const ask = await worthAsking(s, materials, drafted.map((q, i) => `${i + 1}. ${q.point} (${q.options.join(" / ")})`));
  parts.push({ step: "מה באמת צריך לשאול", usd: ask.usd });
  const questions: CheapQuestion[] = await Promise.all(
    drafted
      .filter((_, i) => ask.keep.includes(i + 1))
      .map(async (q) => {
        const cut = shown[q.crop - 1];
        const image = cut ? (await sharp(await around(cut, q.box)).resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()).toString("base64") : null;
        return { point: q.point, options: q.options.filter(Boolean).slice(0, 3), image };
      }),
  );
  if (ask.extra.length) {
    // the title page, not the binding, which is usually photographed first
    const title = images.find((i) => !i.zoomBox && i.label.includes("· שער ·")) ?? images.find((i) => !i.zoomBox);
    const page = title ? await cropOf(await load(title.sourceKey), title.rotation, { x: 0, y: 0, w: 1, h: 1 }) : null;
    const image = page ? (await sharp(page.data).resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()).toString("base64") : null;
    for (const q of ask.extra.slice(0, Math.max(0, 4 - questions.length))) questions.push({ point: q.point, options: q.options.filter(Boolean).slice(0, 3), image });
  }
  return { materials, questions, angles: ask.angles, parts };
}

/** the line the question is about, with room around it for the neighbouring words; the whole cut-out when the box is unusable */
async function around(cut: Buffer, box: number[]) {
  const [x0, y0, x1, y1] = box.map((v) => v / 1000);
  if (box.length !== 4 || !(x1! > x0!) || !(y1! > y0!)) return cut;
  const { width = 0, height = 0 } = await sharp(cut).metadata();
  const padX = Math.max(0.08, (x1! - x0!) * 0.2);
  const padY = Math.max(0.05, (y1! - y0!) * 0.8);
  const left = Math.round(Math.max(0, x0! - padX) * width);
  const top = Math.round(Math.max(0, y0! - padY) * height);
  const w = Math.round(Math.min(1, x1! + padX) * width) - left;
  const h = Math.round(Math.min(1, y1! + padY) * height) - top;
  return w > 40 && h > 20 ? sharp(cut).extract({ left, top, width: w, height: h }).toBuffer() : cut;
}

/** after the research: what to ask the editor before writing. There is always something: it steers the second research */
export async function worthAsking(s: CheapSettings, m: CheapMaterials, questions: string[]) {
  try {
    const res = await new ClaudeProvider(HELPER, s.anthropicKey, "medium").generate(
      request(
        "cheap_ask",
        ASK_SCHEMA,
        "אתה העורך הראשי של קטלוג מכירות ספרים. לפני הכתיבה אתה שואל את העורך את מה שיכוון את החקירה והכתבה.",
        `לפניך הממצאים ושאלות על כתב היד שהוצעו. אחרי התשובות תתבצע חקירה נוספת לפיהן.\n- keep: מספרי שאלות כתב היד שהתשובה עליהן משנה את הכתבה, שאפשר לענות עליהן מתוך הצילום, ושהחקירה לא פתרה. אפשר שלא נשאר דבר.\n- extra: שאלות נוספות לעורך, שמחזיק את הספר ומכיר את התחום: על המחבר, המהדורה, המדפיס, שלמות העותק, מקורו, או מה שידוע לו ומייחד אותו. רק שאלה שהתשובה עליה תכוון את החקירה או תשנה את הכתבה, על הספר הזה דווקא (לפי מה שחסר, מסופק או מעניין בממצאים) - לא שאלה כללית שמתאימה לכל ספר ולא מה שכבר ברור. לפחות אחת; ביחד עם keep עד 3. options = עד 3 תשובות אפשריות לפי החקירה, קצרות.\n- angles: תמיד 2-3 אפשרויות למה הכתבה תתמקד, החזקה ראשונה, כל אחת משפט עד 12 מילים, רק ממה שבממצאים.\n\n## שאלות כתב היד\n${questions.join("\n") || "(אין)"}\n\n## הממצאים\n${JSON.stringify({ books: m.books, places: m.places, ideas: m.ideas, condition: m.condition })}\n\n## מהרשת\n${m.web}`,
      ),
    );
    const answer = parseAnswer(res.text, askZ);
    return { keep: answer.keep, extra: answer.extra, angles: answer.angles.slice(0, 3), usd: usdOf(HELPER, res.usage) };
  } catch (err) {
    log.warn("cheap route questions failed", { err });
    return { keep: questions.map((_, i) => i + 1), extra: [] as { point: string; options: string[] }[], angles: [] as string[], usd: 0 };
  }
}

/** after the person answered (or skipped): research what was confirmed, then write and edit, once */
export async function finishCheapRoute(s: CheapSettings, materials: CheapMaterials, human: { confirmed: Answer[]; unread: string[]; focus?: string }, cuts: Cut[]) {
  const parts: CheapPart[] = [];
  let web = materials.web;
  if (human.confirmed.length || human.focus) {
    const answers = human.confirmed.map((c) => `- ${c.point} -> ${c.text}`).join("\n");
    const found = await search(s, `העורך, שמחזיק את הספר, מסר את הפרטים הבאים. חקור ברשת לפיהם: כל אדם, מקום, מהדורה ועניין שבהם - מי ומה, מה מייחד אותם בעיני אספנים, ומה הקשר לספר ולאנשים שברישומים. כתוב רק מה שמצאת ומתאים בוודאות, עם המקור.\n\nתשובות העורך:\n${answers || "(אין)"}${human.focus ? `\nהכתבה תתמקד ב: ${human.focus}` : ""}\nהספרים: ${materials.books.map((b) => `${b.title} (${b.place} ${b.year})`).join("; ")}\nהרישומים: ${JSON.stringify(materials.places)}`, FOLLOW_UP_SEARCHES);
    parts.push({ step: "חקירה לפי תשובות העורך", usd: found.usd });
    if (found.text) web = `${web}\n\n## חקירה לפי תשובות העורך\n${found.text}`;
  }
  const edited = await editedText(s, { ...materials, ...human, web, notes: [] }, cuts);
  return { ...edited.text, materials: edited.materials, parts: [...parts, ...edited.parts] };
}

/** the whole route with nobody answering */
export async function runCheapRoute(s: CheapSettings, context: string, imageList: string, images: CheapImage[], load: (key: string) => Promise<Buffer>) {
  const found = await prepareCheapRoute(s, context, imageList, images, load);
  const written = await finishCheapRoute(s, found.materials, { confirmed: [], unread: [] }, found.questions.flatMap((q, i) => (q.image ? [{ crop: i + 1, image: Buffer.from(q.image, "base64") }] : [])));
  return { ...written, questions: found.questions, parts: [...found.parts, ...written.parts] };
}
