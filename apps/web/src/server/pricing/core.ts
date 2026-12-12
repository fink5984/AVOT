/*
 * The starting price SUGGESTION: past sales on Bidspirit of the same edition, the same work, the same kind of
 * provenance and the same class of item -> one suggested opening price, with the sales it stands on.
 * Pure (no database, no "server-only"): the server job and the batch script both run it. The model and the transport
 * are given by the caller. It only ever suggests; nothing here writes a price.
 */

export interface PricingText {
  /** the headline and description a person edited: the main source */
  headline: string;
  description: string;
  /** the AI highlight, when there is one */
  highlight: unknown;
  /** the book's own fields, filled by the AI and rarely edited: a weak hint only */
  hints: Record<string, unknown>;
}

export interface Sale {
  key: string;
  house: string;
  date: string;
  currency: string;
  title: string;
  description: string;
  opening: number | null;
  sold: number | null;
  url: string;
}

export type Tier = "A" | "B" | "C" | "D";

export interface Finding {
  key: string;
  tier: Tier;
  title: string;
  house: string;
  date: string;
  url: string;
  /** in USD */
  openingUsd: number | null;
  soldUsd: number | null;
  differences: string;
  featureGap: string;
  weight: number;
  anchor: string | null;
}

export interface TierStats {
  count: number;
  soldCount: number;
  medianSold: number | null;
  minSold: number | null;
  maxSold: number | null;
  bestOpening: number | null;
  failedOpenings: number[];
}

export interface PriceSuggestionResult {
  openingUsd: number;
  lowUsd: number | null;
  highUsd: number | null;
  confidence: "high" | "medium" | "low";
  reasoning: string;
  caveats: string;
  provenance: { person: string; kind: string; plainCopyOpeningUsd: number | null; premiumUsd: number | null; basis: string } | null;
  findings: Finding[];
  stats: Partial<Record<Tier, TierStats>>;
  queries: { q: string; count: number }[];
  /** the text and books this price was made from: a later change is judged against it */
  source?: { headline: string; description: string; books: string[] };
}

/** One structured model call. */
export type Llm = <T>(a: { stage: "queries" | "judge" | "price"; instructions: string; userText: string; schema: Record<string, unknown>; maxOutputTokens: number }) => Promise<T>;
/** One search of ENDED auctions. */
export type Search = (query: string, limit: number) => Promise<any>;

export const USD_PER: Record<string, number> = { "₪": 1 / 3.3, "€": 1.08, "£": 1.27, $: 1 };
const usd = (v: number | null, cur: string) => (v === null ? null : Math.round(v * (USD_PER[Object.keys(USD_PER).find((k) => String(cur).includes(k)) ?? "$"] ?? 1)));

const NICE = [10, 15, 20, 25, 30, 40, 50, 60, 70, 80, 100, 120, 150, 180, 200, 250, 300, 350, 400, 500, 600, 700, 800, 1000, 1200, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 15000, 20000, 30000, 50000];
export const nice = (n: number) => NICE.reduce((b, x) => (Math.abs(x - n) < Math.abs(b - n) ? x : b), NICE[0]!);

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

export function tierStats(items: { openingUsd: number | null; soldUsd: number | null }[]): TierStats {
  const withOpen = items.filter((i) => i.openingUsd);
  const sold = items.filter((i) => i.soldUsd !== null).map((i) => i.soldUsd!);
  let best: number | null = null;
  for (const level of [...new Set(withOpen.map((i) => i.openingUsd!))].sort((a, b) => a - b)) {
    const under = withOpen.filter((i) => i.openingUsd! <= level);
    if (under.length >= 2 && under.filter((i) => i.soldUsd !== null).length / under.length >= 0.8) best = level;
  }
  return { count: items.length, soldCount: sold.length, medianSold: median(sold), minSold: sold.length ? Math.min(...sold) : null, maxSold: sold.length ? Math.max(...sold) : null, bestOpening: best, failedOpenings: withOpen.filter((i) => i.soldUsd === null).map((i) => i.openingUsd!) };
}

// ---------------------------------------------------------------- Bidspirit

const SEARCH_URL = "https://il.bidspirit.com/services/search/searchItemsWithSearchServer/";
export const searchUrl = (query: string, limit: number) =>
  `${SEARCH_URL}?contentType=ART&fuzzy=false&house=all&includeShops=false&lang=he&limit=${limit}&region=IL&skip=0&skipCorrection=false&tag=&templateCode=by_relevance&time=PAST&token=${encodeURIComponent(query)}`;

/** The public search, with Node's fetch and two retries. */
export const fetchSearch: Search = async (query, limit) => {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(searchUrl(query, limit), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(40_000) });
      if (!res.ok) throw new Error(`Bidspirit answered ${res.status}`);
      return await res.json();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw last;
};

/** One request at a time with a pause, however many books are priced at once. */
export function politeSearch(inner: Search, pauseMs = 1500): Search {
  let chain: Promise<unknown> = Promise.resolve();
  return (query, limit) => {
    const mine = chain.then(() => inner(query, limit));
    chain = mine.catch(() => undefined).then(() => new Promise((r) => setTimeout(r, pauseMs)));
    return mine;
  };
}

const strip = (html: string | null | undefined) => (html ?? "").replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();

export function salesOfAnswer(answer: any): Sale[] {
  const data = answer?.lotsData;
  if (!data?.items) return [];
  const sold = new Map<string, number>((answer.purchases ?? []).map((p: any) => [p.lotKey, Number(p.actionPrice)]));
  return data.items.map((it: any) => {
    const key = `${it.ownerKey}_${it.idInApp}`;
    const auction = data.auctions?.[String(it.ownerKey)] ?? {};
    const text = strip(it.description);
    return {
      key,
      house: data.houses?.[it.houseCode]?.name ?? it.houseCode,
      date: auction.date ?? "",
      currency: auction.currency ?? "$",
      title: (it.name ?? "").trim() || text.slice(0, 80),
      description: text.slice(0, 450),
      opening: Number.isFinite(it.startPrice) && it.startPrice > 0 ? it.startPrice : null,
      sold: sold.get(key) ?? null,
      // the site sends a visitor to its home page when the last path segment is missing: any text will do
      url: `https://il.bidspirit.com/ui/lotPage/${it.houseCode}/source/search/auction/${it.ownerKey}/lot/${it.idInApp}/lot?lang=he`,
    };
  });
}

// ---------------------------------------------------------------- prompts

const QUERIES = `אתה עוזר לבית מכירות פומביות של ספרים יהודיים עתיקים. תקבל את הכותרת והתיאור שכתב העורך, את ההיילייט של ה-AI, ורמזים חלשים משדות הספר (מולאו אוטומטית ולא נבדקו: אל תסתמך עליהם אם הם סותרים את הטקסט). הבן מהטקסט איזה פריט זה, מי המחבר, איזו מהדורה ושנה, ומה מיוחד בעותק (ייחוס לאדם, חתימה, הקדשה, הגהות), והסק מזה את החיפושים. החזר JSON בלבד.
provenance: אם יש בעותק ייחוס או מאפיין מיוחד: person, kind (בעברית: בעלות, חתימה, הקדשה, הגהות), stated (מה כתוב על כך). אחרת person ריק. אל תייחס לאדם דבר שהטקסט לא אומר עליו. ייחוס הוא רק מה שיש בעותק הזה עצמו (בעלות, חתימה, חותמת, הקדשה, הגהות בכתב יד). המחבר, העורך, המוציא לאור, המדפיס או המסכים אינם ייחוס.
כל ניסוח הוא חיפוש קצר (1 עד 4 מילים, כל מילה נוספת מצמצמת) כפי שבית מכירות כותב בכותרת. חפש בהרחבה ואל תחזור על ניסוח.
- bookQueries (עד 5): הפריט והמהדורה המדויקים בכמה צורות: שם ומקום, שם ושנה באותיות ובספרות, כתיב מלא וחסר, עם ה"א הידיעה ובלי, איות אחר של המקום.
- workQueries (עד 4): אותו חיבור בכל מהדורה: שם בלבד, שם ומחבר, כינוי המחבר, שם מקוצר.
- featureQueries (עד 4): כשיש ייחוס: האדם עצמו וסוג המאפיין (עותק של פלוני, חתימת פלוני), וגם ניסוח כללי של אותו סוג (עותק אישי של אדמו"ר). אחרת ריק.
- classQueries (עד 3): סוג הפריט הכללי, לקנה מידה (סידור דפוס צילום, מכתב אדמו"ר, קונטרס). תמיד.`;

const MORE = `חיפוש במכירות קודמות מצא מעט פריטים מהחיבור שלנו. תקבל את הפריט, את הניסוחים שנוסו עם מספר התוצאות, וכותרות רלוונטיות שנמצאו. הצע עד 8 ניסוחים חדשים ושונים (1 עד 3 מילים): איות אחר, שם מקוצר, המחבר לבדו או כינויו, החיבור שהספר פירוש עליו, בית הדפוס והמקום. החזר JSON בלבד.`;

const JUDGE = `אתה מסווג תוצאות חיפוש במכירות קודמות ביחס לפריט שלנו, כדי לתמחר אותו. החזר JSON בלבד.
tier:
- A: אותו פריט ואותה מהדורה.
- B: אותו חיבור במהדורה או בדפוס אחר.
- C: פריט אחר שמשותף לו מאפיין מיוחד מהסוג שיש אצלנו (אותו אדם, או ייחוס דומה). ציין ב-differences את מעמד האדם שלהם ביחס לשלנו, כי המעמד קובע מחיר.
- D: פריט מאותה קבוצה (סוג, תקופה, פורמט, רמת ערך), לקנה מידה בלבד.
החזר רשומה רק לפריטים שימושיים: לא לחבילות של הרבה פריטים ולא ללא קשורים.
- featureGap: they_have_more רק כשאצלם יש במפורש משהו חריג שמעלה מחיר ואין לנו (חתימה או עותק אישי של אדם מוכר, הקדשה של אדם חשוב, מצב או כריכה יוצאי דופן). הגהות רגילות, חותמת לא מזוהה או מצב טוב אינם נחשבים. we_have_more בכיוון ההפוך. אחרת equal.
- differences: בעברית ובקצרה.
- weight: 0 עד 1. אל תמציא פרטים שלא כתובים.`;

const PRICE = `אתה מציע מחיר פתיחה לפריט שעומד להימכר במכירה פומבית. בית המכירות רוצה להרוויח: פתיחה גבוהה ככל שעדיין נמכרת בדרך כלל, לא פתיחה נמוכה, ותמיד על סמך פריטים שנמכרו. תקבל את הפריט (הכותרת והתיאור של העורך), את הפריטים שסווגו לשכבות A עד D בדולרים, וסטטיסטיקה לכל שכבה שחושבה בקוד (אל תחשב מחדש).
1. חובה להחזיר מחיר מספרי. כשהנתונים דלים, בחר את הסביר ביותר, סמן ביטחון נמוך והסבר.
2. שכבה A עם שתי מכירות לפחות היא העיקר. בלעדיה שכבה B (מהדורה מוקדמת שווה בדרך כלל יותר מצילום מאוחר), ואחריה C ו-D.
3. ממכירות קודמות: פתיחה עד 40% מחציון המכירות נמכרה כמעט תמיד אבל נסגרה נמוך; פתיחה של 70% עד 100% מהחציון נמכרה היטב והביאה את ההכנסה הטובה ביותר; מעל החציון אחוז המכירה יורד. לכן ברירת המחדל היא בטווח reference.targetLowUsd עד reference.targetHighUsd. סטייה רק מנימוק מהנתונים: פתיחה שנכשלה בהשוואה קרובה (אז מתחתיה), או ראיה שפתיחה גבוהה יותר נמכרה באותה מהדורה. הפחתה בגלל מצב: עד 15%, ועד 30% בפגם חמור.
4. ייחוס: קודם plainCopyOpeningUsd (עותק רגיל), ואחר כך התוספת, רק על סמך פריטים מיוחסים בשכבה C (אותו אדם או מעמד דומה). בלי ראיה התוספת קטנה ומסומנת כלא מבוססת. openingUsd כולל אותה. ללא ייחוס premiumUsd הוא 0.
5. פריטים שיש להם משהו שאין לנו (they_have_more) אינם בסיס למחיר.
6. anchors: 2 עד 5 מפתחות של הפריטים שעליהם נשען המחיר, ולכל אחד מה לקחת ממנו.
reasoning: עד 5 משפטים. caveats: מה לא ודאי.
7. לוט של כמה ספרים או פריטים יחד אינו עוגן ואינו בסיס למחיר.
8. כל הטקסטים בתשובה (reasoning, caveats, provenanceBasis, use) בעברית בלבד. לעולם לא באנגלית.`;

// ---------------------------------------------------------------- schemas

const str = { type: "string" };
const num = { type: "number" };
const strs = { type: "array", items: str };
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const oneOf = (...values: string[]) => ({ type: "string", enum: values });

const QUERIES_SCHEMA = obj({ extracted: obj({ work: str, author: str, year: str, place: str, edition: str, provenance: obj({ person: str, kind: str, stated: str }) }), bookQueries: strs, workQueries: strs, featureQueries: strs, classQueries: strs });
const MORE_SCHEMA = obj({ queries: strs });
const JUDGE_SCHEMA = obj({ judged: { type: "array", items: obj({ key: str, tier: oneOf("A", "B", "C", "D"), differences: str, featureGap: oneOf("equal", "they_have_more", "we_have_more"), weight: num }) } });
const PRICE_SCHEMA = obj({ plainCopyOpeningUsd: num, provenancePremiumUsd: num, provenanceBasis: str, openingUsd: num, expectedSaleLowUsd: num, expectedSaleHighUsd: num, confidence: oneOf("high", "medium", "low"), anchors: { type: "array", items: obj({ key: str, use: str }) }, reasoning: str, caveats: str });

// ---------------------------------------------------------------- the run

interface Extracted {
  work: string;
  author: string;
  year: string;
  place: string;
  edition: string;
  provenance: { person: string; kind: string; stated: string };
}
interface Judged {
  key: string;
  tier: Tier;
  differences: string;
  featureGap: string;
  weight: number;
}

const ENOUGH_SAME_WORK = 8;
const BATCH = 40;

export async function suggestPrice(text: PricingText, deps: { llm: Llm; search: Search }): Promise<PriceSuggestionResult> {
  const item = { editorHeadline: text.headline, editorDescription: text.description.slice(0, 4000), aiHighlight: text.highlight, weakHints: text.hints };
  const itemBlock = "# הפריט שלנו\n```json\n" + JSON.stringify(item, null, 1) + "\n```";
  const q = await deps.llm<{ extracted: Extracted; bookQueries: string[]; workQueries: string[]; featureQueries: string[]; classQueries: string[] }>({ stage: "queries", instructions: QUERIES, userText: itemBlock, schema: QUERIES_SCHEMA, maxOutputTokens: 4000 });

  const found = new Map<string, Sale & { hits: number }>();
  const classOnly = new Set<string>();
  const tried: { q: string; count: number }[] = [];
  const search = async (raw: string, isClass = false) => {
    const query = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (query.length < 2 || tried.some((t) => t.q === query)) return;
    const answer = await deps.search(query, isClass ? 20 : 50);
    tried.push({ q: query, count: Number(answer?.count ?? 0) });
    for (const sale of salesOfAnswer(answer)) {
      const hit = found.get(sale.key);
      if (hit) hit.hits++;
      else {
        found.set(sale.key, { ...sale, hits: 1 });
        if (isClass) classOnly.add(sale.key);
      }
      if (!isClass) classOnly.delete(sale.key);
    }
  };

  const work = String(q.extracted?.work || text.headline || "");
  const words = work.replace(/["'״׳().,:\-]/g, " ").split(/\s+/).filter((w) => w.length > 1 && !["ספר", "של", "על"].includes(w));
  const relevance = (s: Sale) => {
    const hay = (s.title + " " + s.description).replace(/["'״׳]/g, "");
    return words.length ? words.filter((w) => hay.includes(w)).length / words.length : 0;
  };
  const ranked = () => [...found.values()].sort((a, b) => relevance(b) - relevance(a) || b.hits - a.hits || Number(b.sold !== null) - Number(a.sold !== null));

  for (const query of [...(q.bookQueries ?? []).slice(0, 5), work, work.replace(/^(ספר|סידור)\s+/, ""), ...(q.workQueries ?? []).slice(0, 4), ...(q.featureQueries ?? []).slice(0, 4)]) await search(query);
  for (const query of (q.classQueries ?? []).slice(0, 3)) await search(query, true);

  const judge = async (sales: Sale[]): Promise<Judged[]> => {
    const batches = Array.from({ length: Math.ceil(sales.length / BATCH) }, (_, i) => sales.slice(i * BATCH, (i + 1) * BATCH));
    const answers = await Promise.all(
      batches.map(async (batch) => {
        const ask = () =>
          deps.llm<{ judged: Judged[] }>({ stage: "judge", instructions: JUDGE, userText: itemBlock + "\n# תוצאות\n```json\n" + JSON.stringify(batch.map((s) => ({ key: s.key, title: s.title, description: s.description, date: s.date, house: s.house }))) + "\n```", schema: JUDGE_SCHEMA, maxOutputTokens: 12000 });
        // one bad answer must not lose a batch of sales
        const answer = await ask().catch(() => ask());
        return (answer.judged ?? []).filter((j) => batch.some((s) => s.key === j.key));
      }),
    );
    return answers.flat();
  };

  const first = [...ranked().filter((s) => !classOnly.has(s.key)).slice(0, 140), ...ranked().filter((s) => classOnly.has(s.key)).slice(0, 20)];
  const judged = await judge(first);
  if (judged.filter((j) => j.tier === "A" || j.tier === "B").length < ENOUGH_SAME_WORK) {
    const more = await deps.llm<{ queries: string[] }>({ stage: "queries", instructions: MORE, userText: JSON.stringify({ item: text.headline, extracted: q.extracted, tried, relevantTitles: judged.map((j) => found.get(j.key)?.title).slice(0, 15) }), schema: MORE_SCHEMA, maxOutputTokens: 2000 });
    const seen = new Set(first.map((s) => s.key));
    for (const query of (more.queries ?? []).slice(0, 8)) await search(query);
    judged.push(...(await judge(ranked().filter((s) => !seen.has(s.key) && !classOnly.has(s.key)).slice(0, 80))));
  }

  const findings: Finding[] = judged.map((j) => {
    const s = found.get(j.key)!;
    return { key: j.key, tier: j.tier, title: s.title.slice(0, 120), house: s.house, date: s.date, url: s.url, openingUsd: usd(s.opening, s.currency), soldUsd: usd(s.sold, s.currency), differences: j.differences, featureGap: j.featureGap, weight: j.weight, anchor: null };
  });
  const stats: Partial<Record<Tier, TierStats>> = {};
  for (const t of ["A", "B", "C", "D"] as const) stats[t] = tierStats(findings.filter((f) => f.tier === t && f.featureGap !== "they_have_more" && f.weight >= 0.25));
  const order = ["A", "B", "D", "C"] as const;
  const refTier = order.find((t) => stats[t]!.soldCount >= 2) ?? order.find((t) => stats[t]!.soldCount >= 1);
  const refSold = refTier ? stats[refTier]!.medianSold : null;
  const reference = refSold ? { tier: refTier, medianSoldUsd: refSold, targetLowUsd: nice(0.7 * refSold), targetHighUsd: nice(refSold) } : null;

  const p = await deps.llm<any>({
    stage: "price",
    instructions: PRICE,
    userText: itemBlock + "\n# סטטיסטיקה (בלי פריטים שיש להם משהו שאין לנו)\n```json\n" + JSON.stringify({ ...stats, reference }) + "\n```\n# הפריטים (בדולרים)\n```json\n" + JSON.stringify(findings.map(({ url: _url, anchor: _anchor, ...f }) => f)) + "\n```",
    schema: PRICE_SCHEMA,
    maxOutputTokens: 8000,
  });

  for (const a of p.anchors ?? []) {
    const f = findings.find((x) => x.key === a.key);
    if (f) f.anchor = String(a.use);
  }
  let opening = Number(p.openingUsd);
  let confidence: PriceSuggestionResult["confidence"] = ["high", "medium", "low"].includes(p.confidence) ? p.confidence : "low";
  let caveats = String(p.caveats ?? "");
  if (!Number.isFinite(opening) || opening <= 0) {
    opening = stats[refTier ?? "D"]?.bestOpening ?? (refSold ? refSold * 0.7 : 40);
    confidence = "low";
    caveats = "המחיר חושב בקוד כי המודל לא החזיר מספר. " + caveats;
  }
  if (!findings.length) {
    confidence = "low";
    caveats = "לא נמצאה אף מכירה להשוואה: זו הערכה כללית בלבד. " + caveats;
  }
  const person = q.extracted?.provenance?.person?.trim();
  return {
    openingUsd: nice(opening),
    lowUsd: Number(p.expectedSaleLowUsd) || null,
    highUsd: Number(p.expectedSaleHighUsd) || null,
    confidence,
    reasoning: String(p.reasoning ?? ""),
    caveats,
    provenance: person ? { person, kind: q.extracted.provenance.kind, plainCopyOpeningUsd: Number(p.plainCopyOpeningUsd) || null, premiumUsd: Number(p.provenancePremiumUsd) || 0, basis: String(p.provenanceBasis ?? "") } : null,
    findings,
    stats,
    queries: tried,
  };
}
