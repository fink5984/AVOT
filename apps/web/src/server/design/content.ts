/*
 * The approved catalog headline and description are the ONLY source of truth for the texts on a designed cover. The
 * bibliographic fields are not: editors often correct a year or a name only inside the catalog text.
 *
 * Every text a design shows is checked here against that catalog text, deterministically; what cannot be confirmed is
 * left out (never shown), and flagged so a focused AI check can offer a new, again verified, value.
 * Pure: unit tested.
 */
import { createHash } from "node:crypto";
import { BADGE_CODES, designCopySchema, emptyCopy, type BadgeCode, type DesignCopy } from "./types";

/** Same text for comparison: no niqqud / cantillation, quote marks unified away, punctuation to spaces. */
export function normalizeHebrew(s: string | null | undefined): string {
  return String(s ?? "")
    .normalize("NFC")
    .replace(/[֑-ֽֿ-ׇ]/g, "")
    .replace(/["'`״׳“”‘’„]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export const contentHashOf = (headline: string | null | undefined, description: string | null | undefined) =>
  createHash("sha256").update(`${(headline ?? "").trim()}\u0000${(description ?? "").replace(/\r\n?/g, "\n").trim()}`).digest("hex").slice(0, 24);

/** one-letter prefixes a Hebrew word may carry (ו, ה, ב, ל, מ, ש, כ, ד - up to three) */
const PREFIX = "[והבלמשכד]{0,3}";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The big words say again what another line of the cover already says (most of their content words are there): they would only repeat it. */
export function repeatsLine(lead: string | null | undefined, others: (string | null | undefined)[]): boolean {
  const want = normalizeHebrew(lead).split(" ").filter((w) => w && !STOP.has(w)).map(stem);
  if (!want.length) return false;
  const have = new Set(others.flatMap((o) => normalizeHebrew(o).split(" ").filter(Boolean).map(stem)));
  return want.filter((w) => have.has(w)).length / want.length >= 0.6;
}

/** The value appears in the text as a phrase (its first word may carry a prefix: "בזולקווא"). */
export function containsPhrase(text: string, value: string): boolean {
  const v = normalizeHebrew(value);
  if (!v) return false;
  const t = normalizeHebrew(text);
  return new RegExp(`(?<![\\p{L}\\p{N}])${PREFIX}${escapeRe(v)}(?![\\p{L}\\p{N}])`, "u").test(t);
}

const STOP = new Set(["של", "עם", "על", "את", "מאת", "או", "גם", "כל", "זה", "the", "of", "and", "with"]);
const stem = (w: string) => (w.length > 3 ? w.replace(/(ות|ים|ה|ת)$/, "") : w);

/** Words that only join facts in a sentence of prose; they claim nothing, so the catalog text need not contain them. */
/** The quoted passage is in the text; a quote shortened with "..." has to be there piece by piece. */
export function passageIn(text: string, quote: string): boolean {
  const have = normalizeHebrew(text);
  const pieces = quote.split(/\.{3,}|…/).map(normalizeHebrew).filter(Boolean);
  return pieces.length > 0 && pieces.every((piece) => have.includes(piece));
}

export const PROSE_WORDS = ["כרך", "בכרך", "הכרך", "ובו", "בו", "שבו", "יחד", "כרוך", "כרוכים", "וכן", "וגם", "בנוסף", "בעותק", "העותק", "עותק", "כולל", "הכולל", "ספר", "הספר", "ספרים", "וספרים", "נוספים", "חיבור", "חיבורים", "החיבורים", "מופיעות", "מופיעה", "מופיעים", "זה", "זו"];

/** words that only describe what a close-up visibly is; names and facts in a caption still need the description */
const CAPTION_WORDS = ["בכתב", "בעלים", "יד", "ידו", "כתב", "הגהה", "הגהות", "חותמת", "חותמות", "חתימה", "הקדשה", "הבעלים", "בעלות", "בעל", "בעותק"];
/** joining words of the line above the title ("עם הקדשה מאת", "הגהות בכתב יד"): the claim words themselves are checked */
const KICKER_WORDS = ["מאת", "בכתב", "יד", "ידו"];
/** what is told first on a cover */
const BADGE_PRIORITY: BadgeCode[] = ["GLOSSES", "DEDICATION", "SIGNATURE", "MANUSCRIPT", "STAMP", "FIRST_EDITION", "ERETZ_ISRAEL", "RARE", "TWO_WORKS", "SET"];
const COUNT_HE = ["", "", "שני", "שלושה", "ארבעה", "חמישה"];

/** Every content word of the value appears somewhere in the text (prefixes and simple endings ignored). */
export function wordsSupported(text: string, value: string, free: readonly string[] = []): boolean {
  const have = normalizeHebrew(text).split(" ");
  const stems = new Set<string>();
  for (const w of have) {
    stems.add(stem(w));
    for (let i = 1; i <= 3 && i < w.length - 1; i++) if (new RegExp(`^${PREFIX}$`).test(w.slice(0, i))) stems.add(stem(w.slice(i)));
  }
  const skip = new Set(free.map((w) => normalizeHebrew(w)));
  // the word as it stands, and with each prefix that may be taken off it ("מהספרים" → "הספרים" → "ספרים")
  const forms = (w: string) => {
    const out = [w];
    for (let i = 1; i <= 3 && i < w.length - 1; i++) if (new RegExp(`^${PREFIX}$`).test(w.slice(0, i))) out.push(w.slice(i));
    return out;
  };
  // a lone letter left from "ה-100,000" is only the prefix
  const want = normalizeHebrew(value).split(" ").filter((w) => w.length > 1 && !STOP.has(w) && !forms(w).some((f) => skip.has(f)));
  // a value made only of free words claims nothing
  return (want.length > 0 || free.length > 0) && want.every((w) => stems.has(stem(w)) || forms(w).some((f) => stems.has(stem(f))) || stems.has(stem(w.replace(/^[והבל]/, ""))));
}

/* ───────────── years ───────────── */

const GEMATRIA: Record<string, number> = { א: 1, ב: 2, ג: 3, ד: 4, ה: 5, ו: 6, ז: 7, ח: 8, ט: 9, י: 10, כ: 20, ך: 20, ל: 30, מ: 40, ם: 40, נ: 50, ן: 50, ס: 60, ע: 70, פ: 80, ף: 80, צ: 90, ץ: 90, ק: 100, ר: 200, ש: 300, ת: 400 };

export interface YearMention {
  /** the text as written */
  raw: string;
  /** civil years it may stand for */
  civil: number[];
  hebrew: boolean;
  index: number;
}

/** Year mentions of a text: civil (1400-2099) and Hebrew written with gershayim (תקע"ב, ה'תר"ח). */
export function yearsIn(text: string): YearMention[] {
  const out: YearMention[] = [];
  for (const m of text.matchAll(/(?<![\d.,])(1[4-9]\d\d|20\d\d)(?![\d]|[.,]\d)/g)) out.push({ raw: m[0], civil: [Number(m[0])], hebrew: false, index: m.index });
  for (const m of text.matchAll(/(?<![א-ת])(?:ה['׳])?([ת][א-ת]{0,4}["״][א-ת])(?![א-ת])/g)) {
    const value = [...m[1]!.replace(/["״]/g, "")].reduce((s, c) => s + (GEMATRIA[c] ?? 0), 0);
    // 5400-5799 = 1640-2039; a Hebrew year starts in the autumn of the civil year before
    if (value >= 400 && value <= 800) out.push({ raw: m[0], civil: [value + 5000 - 3761, value + 5000 - 3760], hebrew: true, index: m.index });
  }
  return out.sort((a, b) => a.index - b.index);
}

export const sameYear = (a: YearMention, b: YearMention) => a.civil.some((y) => b.civil.includes(y));

/** A Hebrew year written beside a civil year it cannot be (תרט"ו [1848]): one of the two is wrong. */
export function mismatchedYears(text: string): { hebrew: string; civil: string }[] {
  const all = yearsIn(text);
  const out: { hebrew: string; civil: string }[] = [];
  for (const h of all.filter((y) => y.hebrew)) {
    const after = text.slice(h.index + h.raw.length, h.index + h.raw.length + 12);
    const civil = /^\s*[[(]\s*(\d{4})\s*[\])]/.exec(after)?.[1];
    if (civil && !h.civil.includes(Number(civil))) out.push({ hebrew: h.raw, civil });
  }
  return out;
}

/** The text states years that contradict each other: no year can be shown until a person resolves it. */
export function yearConflict(headline: string, description: string): boolean {
  if (mismatchedYears(`${headline}\n${description}`).length) return true;
  const h = yearsIn(headline);
  const d = yearsIn(description);
  return h.length > 0 && d.length > 0 && h.every((x) => !d.some((y) => sameYear(x, y)));
}

/* ───────────── badges ───────────── */

const BADGE_TRIGGERS: Record<BadgeCode, RegExp> = {
  FIRST_EDITION: /(מהדורה ראשונה|דפוס ראשון|מהדורת? בכורה|הדפסה ראשונה)/,
  SIGNATURE: /(?<![א-ת])[והבלמשכד]{0,3}(חתימת|חתימה|חתום|חתימות)(?![א-ת])/,
  DEDICATION: /(?<![א-ת])[והבלמשכד]{0,3}(הקדשה|הקדשת|הקדשות)(?![א-ת])/,
  // "הגהות" alone may be a printed commentary: hand writing (said close by), or a person's stamp together with their glosses
  GLOSSES: /(?<![א-ת])[והבלמשכד]{0,3}(הגהות|הגהה)[^.\n,;]{0,30}?(בכתב יד|בכתב-יד|בכתי|כתב ידו|כתב ידם|כתב יד קודשו|בעצם כתב|בעצם כתי|ממנו|בעפרון|בדיו|בכת"י|בכת״י|באותו כת)|(הגהות|הגהה)[^.\n]{0,60}?(שנכתבו|שנכתבה)[^.\n]{0,40}?(בשוליים|בגליון|ביד|בכתב|בדיו|בעפרון)|(חתימה|חתימות) ו(הגהה|הגהות)|(בכתב ידו|בעצם כתב ידו)[^.\n,;]{0,20}?(הגהות|הגהה)|חות(מת|מות)[^.\n]{0,24}[ ו]הגהות/,
  STAMP: /(?<![א-ת])[והבלמשכד]{0,3}(חותמת|חותמות)(?![א-ת])/,
  MANUSCRIPT: /(?<![א-ת])[והבלמשכד]{0,3}(כתב יד|כתב-יד)(?![א-ת])/,
  RARE: /(?<![א-ת])[והבלמשכד]{0,3}(נדיר|נדירה|נדירים)(?![א-ת])/,
  ERETZ_ISRAEL: /(דפוסי? ארץ ישראל|נדפס (בירושלים|בצפת|בטבריה|ביפו)|דפוס (ירושלים|צפת))/,
  TWO_WORKS: /(שני (חיבורים|ספרים)|2 (חיבורים|ספרים))/,
  SET: /(?<![א-ת])[הב]?(סט|סדרה שלמה)(?![א-ת])/,
};
const NEGATION = /(?<![א-ת])(אין|ללא|בלי|לא|אינו|אינה|חסר|חסרה|ספק|אולי|כנראה|ייתכן|מיוחסת? ל)(?![א-ת])[^.\n]{0,24}$/;

/** The catalog text states the badge as a fact (not negated, not hedged). */
export function badgeSupported(badge: BadgeCode, text: string): boolean {
  const re = new RegExp(BADGE_TRIGGERS[badge].source, "g");
  for (const m of text.matchAll(re)) {
    // "מכתב יד ..." is a letter, not a manuscript
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    if (!NEGATION.test(before)) return true;
  }
  return false;
}

/** Handwritten glosses the catalog text states are one of the copy's highlights: the cover always says so. */
export function withGlossBadge(copy: DesignCopy, text: string): DesignCopy {
  if (copy.badges.includes("GLOSSES") || !badgeSupported("GLOSSES", text)) return copy;
  return { ...copy, badges: ["GLOSSES" as const, ...copy.badges].slice(0, 4) };
}

/* ───────────── verification ───────────── */

export interface CopyIssue {
  field: string;
  value: string;
  reason: string;
  action: "removed" | "replaced";
}

export interface VerifiedCopy {
  copy: DesignCopy;
  issues: CopyIssue[];
  /** a material text had to be removed: a focused AI check of the approved text may offer a new one */
  needsRefresh: boolean;
}

/** The book's own name may stand on the cover when the text has it - also a volume of several works named one by one. */
const nameInText = (full: string, title: string | null | undefined): title is string => !!title && (containsPhrase(full, title) || wordsSupported(full, title));
const firstWords = (s: string, n: number) => s.split(/[,.:;|]| - | – /)[0]!.trim().split(/\s+/).slice(0, n).join(" ");

export interface CatalogText {
  headline: string;
  description: string;
  /** the book's name (a fallback for the title only when the catalog text contains it) */
  bookTitle?: string | null;
}

/** the fields of a copy a person can write by hand (the rest is composed) */
export const MANUAL_FIELDS = ["leadHe", "leadEn", "titleHe", "subtitleHe", "titleEn", "subtitleEn", "authorHe", "placeHe", "placeEn", "yearHe", "yearEn", "hookHe", "hookEn", "aboutHe", "badges", "points", "captions"] as const;

/** Which fields a person changed from `before` to `after`: they become (or stop being) hand-written. */
export function manualAfterEdit(before: DesignCopy, after: DesignCopy): string[] {
  const manual = new Set(before.manual ?? []);
  const record = (c: DesignCopy) => c as unknown as Record<string, unknown>;
  for (const f of MANUAL_FIELDS) {
    const a = JSON.stringify(record(before)[f] ?? null);
    const b = JSON.stringify(record(after)[f] ?? null);
    if (a === b) continue;
    const empty = record(after)[f] == null || record(after)[f] === "" || (Array.isArray(record(after)[f]) && (record(after)[f] as unknown[]).length === 0) || (typeof record(after)[f] === "object" && !Array.isArray(record(after)[f]) && Object.keys(record(after)[f] as object).length === 0);
    if (empty) manual.delete(f);
    else manual.add(f);
  }
  return [...manual];
}

/** A copy made again by the AI keeps the fields a person wrote by hand. */
export function keepManual(previous: DesignCopy | null, next: DesignCopy): DesignCopy {
  const manual = previous?.manual ?? [];
  if (!previous || !manual.length) return next;
  const out = { ...next, manual } as unknown as Record<string, unknown>;
  for (const f of manual) out[f] = (previous as unknown as Record<string, unknown>)[f];
  return out as unknown as DesignCopy;
}

export function verifyCopy(raw: unknown, text: CatalogText): VerifiedCopy {
  const parsed = designCopySchema.safeParse(raw);
  const source = parsed.success ? parsed.data : emptyCopy("");
  // what a person wrote by hand is shown as written: the person vouches for it
  const manual = new Set(source.manual ?? []);
  const byHand = (field: string) => manual.has(field);
  const headline = text.headline ?? "";
  const full = `${headline}\n${text.description ?? ""}`;
  const quoteOk = (field: string) => {
    const q = source.quotes[field];
    return !!q && normalizeHebrew(q).length >= 2 && normalizeHebrew(full).includes(normalizeHebrew(q));
  };
  const issues: CopyIssue[] = [];
  let needsRefresh = false;
  const drop = (field: string, value: string, reason: string, material = true) => {
    issues.push({ field, value, reason, action: "removed" });
    if (material) needsRefresh = true;
    return null;
  };
  const copy: DesignCopy = { ...source, captions: {}, badges: [], quotes: {} };

  // title: a phrase of the approved text; else the book's name if the text has it; else the headline's opening words
  if (source.titleHe && (byHand("titleHe") || containsPhrase(full, source.titleHe) || source.titleHe === text.bookTitle && nameInText(full, text.bookTitle))) copy.titleHe = source.titleHe;
  else {
    const fallback = nameInText(full, text.bookTitle) ? text.bookTitle : firstWords(headline || text.description, 5);
    if (source.titleHe) {
      issues.push({ field: "titleHe", value: source.titleHe, reason: "השם אינו מופיע בכותרת ובתיאור המאושרים", action: "replaced" });
      needsRefresh = true;
    }
    copy.titleHe = fallback;
  }
  const titleKept = copy.titleHe === source.titleHe;
  copy.titleEn = titleKept || byHand("titleEn") ? source.titleEn : null;
  if (!titleKept && !byHand("titleEn") && source.titleEn) drop("titleEn", source.titleEn, "תעתיק של שם שהוחלף", false);

  const anchored = (field: "authorHe" | "placeHe" | "subtitleHe", value: string | null) => {
    if (!value) return null;
    if (byHand(field)) return value;
    if (!containsPhrase(full, value)) return drop(field, value, "אינו מופיע בכותרת ובתיאור המאושרים");
    // the sentence it was read from changed and the headline does not state it: it may no longer be meant this way
    if (source.quotes[field] && !quoteOk(field) && !containsPhrase(headline, value)) return drop(field, value, "המשפט שעליו התבסס השתנה");
    copy.quotes[field] = source.quotes[field] ?? value;
    return value;
  };
  copy.authorHe = anchored("authorHe", source.authorHe);
  copy.placeHe = anchored("placeHe", source.placeHe);
  copy.subtitleHe = anchored("subtitleHe", source.subtitleHe);
  copy.subtitleEn = byHand("subtitleEn") || (copy.subtitleHe === source.subtitleHe && source.subtitleHe) ? source.subtitleEn : null;
  copy.placeEn = byHand("placeEn") || (copy.placeHe && copy.placeHe === source.placeHe) ? source.placeEn : null;

  // years: the same year must still be stated, unambiguously
  const conflict = yearConflict(headline, text.description ?? "");
  const stated = yearsIn(full);
  const yearValue = (field: "yearHe" | "yearEn", value: string | null) => {
    if (!value) return null;
    if (byHand(field)) return value;
    if (conflict) return drop(field, value, "בכותרת ובתיאור מופיעות שנים סותרות");
    const mine = yearsIn(value);
    const found = mine.length ? stated.some((s) => mine.some((m) => sameYear(s, m))) : containsPhrase(full, value);
    if (!found) return drop(field, value, "השנה אינה מופיעה בכותרת ובתיאור המאושרים");
    const inHeadline = mine.length ? yearsIn(headline).some((s) => mine.some((m) => sameYear(s, m))) : containsPhrase(headline, value);
    const others = stated.filter((s) => mine.length && !mine.some((m) => sameYear(s, m)));
    if (!inHeadline && others.length && !quoteOk("yearHe")) return drop(field, value, "בתיאור מופיעות כמה שנים והמשפט שעליו התבסס השתנה");
    return value;
  };
  // the Hebrew year alone: a civil year written beside it in brackets belongs to the English line
  const hebrewYear = byHand("yearHe") ? source.yearHe : source.yearHe?.replace(/\s*[[(]\s*\d{4}\s*[\])]\s*/g, " ").trim() || null;
  copy.yearHe = yearValue("yearHe", hebrewYear);
  // the civil year must agree with the Hebrew one shown
  copy.yearEn = yearValue("yearEn", source.yearEn);
  if (source.yearHe && !copy.yearHe && copy.yearEn && !byHand("yearEn")) {
    const he = yearsIn(source.yearHe);
    if (he.length && yearsIn(copy.yearEn).some((y) => he.some((h) => sameYear(h, y)))) copy.yearEn = drop("yearEn", copy.yearEn, "שייכת לשנה העברית שהוסרה");
  }
  if (copy.yearHe) copy.quotes.yearHe = source.quotes.yearHe ?? copy.yearHe;

  // the big words: every content word of them is in the approved text (or a person wrote them)
  copy.leadHe = source.leadHe && (byHand("leadHe") || (wordsSupported(full, source.leadHe, PROSE_WORDS) && !repeatsLine(source.leadHe, [copy.titleHe, copy.subtitleHe, copy.authorHe]))) ? source.leadHe : null;
  if (source.leadHe && !copy.leadHe) drop("leadHe", source.leadHe, "אינו נתמך בתיאור המאושר או חוזר על שורה אחרת בשער", false);
  copy.leadEn = copy.leadHe && (copy.leadHe === source.leadHe) ? source.leadEn : null;
  if (source.hookHe) {
    const years = yearsIn(source.hookHe);
    const yearsFine = years.every((y) => !conflict && stated.some((s) => sameYear(s, y)));
    // the words themselves must be in the catalog text: a quote alone could be left over from an earlier line
    if (byHand("hookHe") || (yearsFine && wordsSupported(full, source.hookHe, KICKER_WORDS))) {
      copy.hookHe = source.hookHe;
      if (source.quotes.hookHe) copy.quotes.hookHe = source.quotes.hookHe;
    } else {
      copy.hookHe = drop("hookHe", source.hookHe, "אינו נתמך בתיאור המאושר");
    }
  }
  copy.hookEn = byHand("hookEn") || (copy.hookHe && copy.hookHe === source.hookHe) ? source.hookEn : null;
  if (copy.titleHe === source.titleHe && source.quotes.titleHe) copy.quotes.titleHe = source.quotes.titleHe;

  // background text and facts: every word in the catalog text, every year stated (in the passage it came from, so a
  // year of one work of a volume is never written beside another)
  const yearsStated = (value: string, within: string) => {
    const there = yearsIn(within);
    return yearsIn(value).every((y) => there.some((s) => sameYear(s, y)));
  };
  copy.aboutHe = null;
  if (source.aboutHe && byHand("aboutHe")) copy.aboutHe = source.aboutHe;
  else if (source.aboutHe) {
    // sentence by sentence: one sentence that says more than the description does not take the rest with it
    const kept = source.aboutHe.split(/(?<=[.!?])\s+/).filter((sentence) => {
      const fine = wordsSupported(full, sentence, PROSE_WORDS) && yearsStated(sentence, full);
      if (!fine) drop("aboutHe", sentence, "משפט בטקסט הרקע אינו נתמך בתיאור המאושר");
      return fine;
    });
    copy.aboutHe = kept.join(" ") || null;
  }
  copy.points = [];
  for (const point of source.points) {
    if (byHand("points")) {
      copy.points.push(point);
      continue;
    }
    const passageThere = !point.quote || passageIn(full, point.quote);
    if (passageThere && wordsSupported(full, point.he) && yearsStated(point.he, point.quote ?? full)) copy.points.push(point);
    else drop("points", point.he, "הפרט אינו נתמך בתיאור המאושר");
  }

  for (const b of source.badges) {
    if (byHand("badges") || badgeSupported(b, full)) copy.badges.push(b);
    else drop("badge", b, "התיאור המאושר אינו קובע זאת");
  }
  // several works in one volume: said only when the text says they are bound together, and counted from the list
  copy.multiWork = source.multiWork && copy.points.length >= 2 && /כרוכ|כרוך|בכרך|קובץ|מצורפ/.test(full);
  // a number only when the list visibly names every work of the book's own title: a work the model left out would make it false
  const listed = copy.points.map((p) => p.he).join(" ");
  const complete = !!text.bookTitle && wordsSupported(listed, text.bookTitle, PROSE_WORDS);
  copy.volumeHe = copy.multiWork ? `${complete ? (COUNT_HE[copy.points.length] ?? copy.points.length) : "כמה"} ספרים בכרך אחד` : null;
  // a first edition of one of the works is not a first edition of the volume
  if (copy.multiWork) copy.badges = copy.badges.filter((b) => b !== "FIRST_EDITION" && b !== "TWO_WORKS" && b !== "SET");
  copy.badges.sort((a, b) => BADGE_PRIORITY.indexOf(a) - BADGE_PRIORITY.indexOf(b));

  for (const [key, c] of Object.entries(source.captions)) {
    if (byHand("captions")) {
      copy.captions[key] = c;
      continue;
    }
    const quoteStill = !c.quote || normalizeHebrew(full).includes(normalizeHebrew(c.quote));
    if (wordsSupported(full, c.he, CAPTION_WORDS) && quoteStill) copy.captions[key] = c;
    else if (wordsSupported(headline, c.he, CAPTION_WORDS)) copy.captions[key] = { ...c, quote: null };
    else drop(`caption:${key}`, c.he, "הכיתוב אינו נתמך בתיאור המאושר");
  }
  return { copy, issues, needsRefresh };
}

/**
 * A lot of several books, without AI: its whole headline is not a name (a few words of it are), and the year of one of
 * the books is not the year of the lot.
 */
export function lotCopy(text: CatalogText): DesignCopy {
  const copy = autoCopy({ headline: text.headline, description: text.description });
  const years = yearsIn(`${text.headline}\n${text.description}`);
  if (years.some((y) => !sameYear(y, years[0]!))) {
    copy.yearHe = null;
    copy.yearEn = null;
    delete copy.quotes.yearHe;
  }
  return copy;
}

/** A copy made from the catalog text alone (no AI): the name, the year and place when clearly stated, the badges. */
export function autoCopy(text: CatalogText, fields: { title?: string | null; author?: string | null; printPlace?: string | null } = {}): DesignCopy {
  const full = `${text.headline}\n${text.description}`;
  const title = nameInText(full, fields.title) ? fields.title : firstWords(text.headline || text.description || fields.title || "", 5);
  const years = yearsIn(full);
  const year = yearConflict(text.headline, text.description) ? undefined : (yearsIn(text.headline)[0] ?? years[0]);
  const copy = emptyCopy(title);
  if (fields.author && containsPhrase(full, fields.author)) copy.authorHe = fields.author;
  if (fields.printPlace && containsPhrase(full, fields.printPlace)) copy.placeHe = fields.printPlace;
  if (year) {
    if (year.hebrew) copy.yearHe = year.raw;
    else copy.yearEn = year.raw;
  }
  copy.badges = BADGE_CODES.filter((b) => badgeSupported(b, full)).slice(0, 2);
  const sentence = (v: string | null) => (v ? (full.split(/(?<=[.!?])\s+|\n/).find((s) => containsPhrase(s, v) || s.includes(v)) ?? v).slice(0, 300) : null);
  for (const [k, v] of [["authorHe", copy.authorHe], ["placeHe", copy.placeHe], ["yearHe", copy.yearHe]] as const) {
    const q = sentence(v);
    if (q) copy.quotes[k] = q;
  }
  return copy;
}
