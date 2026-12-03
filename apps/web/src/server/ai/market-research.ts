import "server-only";
import { db } from "../db";
import { JobDeferred, LeaseLost } from "../jobs/queue";
import { CostLimitReached } from "./limiter";
import type { AiConfig } from "./config";
import { computeCost } from "./pricing";
import type { PipelineSettings } from "./pipeline-settings";
import { ProviderError, type ProviderUsage } from "./providers/types";
import { lenientJson, researchProviderFor, type Meter } from "./research";
import { cleanWebText, effectiveSearchLimit, hasSearchableIdentification, SEARCH_PRICE_USD, type Identification, type ResearchSettings } from "./research-core";
import { probePage, resolveCitations } from "./research-links";
import { webSearch } from "./research-providers";
import { coerceMarketAnswer, MARKET_JSON_HINT, MARKET_JSON_SCHEMA, MARKET_PROMPT_VERSION, MARKET_RULES, marketAnswerZ, priceOnPage, vetComparables, type Comparable } from "./valuation";

/*
 * The market part of the research: past sales of similar items, through the same provider web search, the same link
 * rules and the same safe page check as the bibliographic research. AVOT's own past sales of the same work are added
 * from the system. Never fails an analysis: a failure is a record with a reason.
 */

export interface MarketRecord {
  status: "completed" | "partial" | "skipped" | "failed";
  reason: string | null;
  version: string;
  provider: "openai" | "gemini" | null;
  model: string | null;
  searched: string[];
  searches: number;
  comparables: Comparable[];
  notes: string[];
  droppedUnverified: number;
  costUsd: number | null;
  durationMs: number;
  accessedAt: string;
}

const empty = (status: MarketRecord["status"], reason: string | null, extra: Partial<MarketRecord> = {}): MarketRecord => ({
  status,
  reason,
  version: MARKET_PROMPT_VERSION,
  provider: null,
  model: null,
  searched: [],
  searches: 0,
  comparables: [],
  notes: [],
  droppedUnverified: 0,
  costUsd: null,
  durationMs: 0,
  accessedAt: new Date().toISOString(),
  ...extra,
});

const normalizeTitle = (s: string) =>
  s
    .replace(/[֑-ׇ]/g, "")
    .replace(/["'״׳.,:;()[\]-]/g, " ")
    .replace(/^\s*(ספר|ספרי)\s+/, "")
    .replace(/\s+/g, " ")
    .trim();

/** AVOT's own completed sales of books with the same title (the system's records: no web, no model). */
export async function internalComparables(organizationId: string, id: Identification, excludeItemId: string, max = 4): Promise<Comparable[]> {
  const title = normalizeTitle(id.title ?? "");
  if (title.length < 3) return [];
  const rows = await db.purchase.findMany({
    where: {
      organizationId,
      status: "ACTIVE",
      hammerPrice: { not: null },
      OR: [{ lot: { title: { contains: title, mode: "insensitive" }, inventoryItemId: { not: excludeItemId } } }, { item: { title: { contains: title, mode: "insensitive" }, id: { not: excludeItemId } } }],
    },
    include: { lot: { include: { catalog: { select: { number: true, name: true, saleDate: true } }, item: { select: { title: true, printYear: true, printPlace: true, conditionNotes: true, edition: true } } } }, item: { select: { title: true, printYear: true, printPlace: true, conditionNotes: true, edition: true } } },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return rows
    .filter((r) => normalizeTitle(r.lot?.title ?? r.item?.title ?? "") === title)
    .slice(0, max)
    .map((r, i) => {
      const book = r.lot?.item ?? r.item;
      const year = book?.printYear ?? null;
      const sameEdition = !!year && !!id.printYear && normalizeTitle(year) === normalizeTitle(id.printYear);
      return {
        id: `a${i + 1}`,
        house: "אבות (מכירה קודמת במערכת)",
        saleName: r.lot ? `קטלוג ${r.lot.catalog.number} - ${r.lot.catalog.name}` : "מכירה שנרשמה לפני המערכת",
        lot: r.lot ? String(r.lot.lotNumber) : null,
        url: null,
        saleDate: (r.lot?.catalog.saleDate ?? r.createdAt).toISOString().slice(0, 10),
        description: [r.lot?.title ?? r.item?.title, book?.printPlace, year].filter(Boolean).join(", "),
        printYear: year,
        edition: book?.edition ?? null,
        condition: book?.conditionNotes?.slice(0, 300) ?? null,
        features: null,
        openingPrice: r.startingPriceAtSale === null ? null : Number(r.startingPriceAtSale),
        hammerPrice: Number(r.hammerPrice),
        totalPrice: r.buyerPremium === null ? null : Number(r.hammerPrice) + Number(r.buyerPremium),
        currency: "USD" as const,
        sold: "sold" as const,
        match: sameEdition ? ("same_edition" as const) : ("similar_item" as const),
        differences: sameEdition ? null : "מהדורה / שנה שאולי שונה: לבדוק",
        priceSource: "רשומת המכירה במערכת",
        verification: "internal" as const,
        verifiedAt: new Date().toISOString(),
      };
    });
}

function userText(id: Identification, maxSearches: number, maxSources: number): string {
  return [
    "# הפריט",
    "```json",
    JSON.stringify({ title: id.title, subtitle: id.subtitle, author: id.author, printPlace: id.printPlace, printYear: id.printYear, edition: id.edition, itemType: id.itemType, mainFeature: id.mainFeature, marks: id.marks }, null, 2),
    "```",
    `לכל היותר ${maxSearches} חיפושים ו-${maxSources} פריטי השוואה (המתאימים ביותר, עם מחיר ידוע).`,
  ].join("\n");
}

export async function runMarketResearch(args: { organizationId: string; itemId: string; cfg: AiConfig; research: ResearchSettings; market: PipelineSettings["market"]; identification: Identification; meter?: Meter }): Promise<{ record: MarketRecord; usage: ProviderUsage | null; searchCostUsd: number }> {
  const { cfg, market, identification: id } = args;
  const started = Date.now();
  const meter: Meter = args.meter ?? ((fn) => fn());
  const internal = await internalComparables(args.organizationId, id, args.itemId);
  const none = (record: MarketRecord) => ({ record, usage: null, searchCostUsd: 0 });
  if (!market.enabled || !args.research.enabled) return none(empty("skipped", "מחקר המחירים כבוי בהגדרות AI", { comparables: internal }));
  if (!hasSearchableIdentification(id)) return none(empty("skipped", "לא זוהה שם או פרט אחר שאפשר לחפש לפיו", { comparables: internal }));
  const p = researchProviderFor(cfg, args.research);
  if ("error" in p) return none(empty("skipped", `שירות החיפוש אינו מוגדר (${p.error})`, { comparables: internal }));
  const maxSearches = effectiveSearchLimit({ ...args.research, maxSearches: market.maxSearches }, p.provider);
  if (maxSearches < 1) return none(empty("skipped", "מגבלת העלות שהוגדרה למחקר נמוכה ממחיר חיפוש אחד", { comparables: internal }));
  const accessedAt = new Date().toISOString();
  const timeoutMs = args.research.timeoutSeconds * 1000;
  try {
    const res = await meter(
      () =>
        webSearch({
          provider: p.provider,
          model: p.model,
          apiKey: p.apiKey,
          baseUrl: p.baseUrl,
          instructions: MARKET_RULES,
          userText: userText(id, maxSearches, market.maxSources),
          schema: MARKET_JSON_SCHEMA as unknown as Record<string, unknown>,
          schemaName: "market_comparables",
          jsonHint: MARKET_JSON_HINT,
          maxSearches,
          maxOutputTokens: 8000,
          timeoutMs,
          // Gemini accepts no hard limit on the number of searches: less thinking keeps it closer to the requested count
          reasoning: p.provider === "gemini" && /^gemini-3/.test(p.model) ? "low" : p.reasoning,
        }),
      timeoutMs,
    );
    let answer;
    try {
      answer = marketAnswerZ.parse(coerceMarketAnswer(JSON.parse(lenientJson(res.text))));
    } catch {
      throw new ProviderError("server", "תשובת מחקר המחירים לא הייתה במבנה הנדרש");
    }
    const citations = res.hostOnly ? await resolveCitations(res.citations) : res.citations;
    const vetted = vetComparables(answer, citations, { max: market.maxSources, hostOnly: res.hostOnly, at: accessedAt });
    // each page is asked once: is the reported price actually written there?
    const comparables: Comparable[] = [];
    for (let i = 0; i < vetted.comparables.length; i += 3) {
      comparables.push(
        ...(await Promise.all(
          vetted.comparables.slice(i, i + 3).map(async (c) => {
            if (!c.url || c.verification === "unverified") return c;
            const page = await probePage(c.url);
            if (page?.body && page.status >= 200 && page.status < 300 && priceOnPage(page.body, c) === true) return { ...c, verification: "price_on_page" as const };
            return c;
          }),
        )),
      );
    }
    const totals = res.usage ? { inputTokens: res.usage.inputTokens, cachedInputTokens: res.usage.cachedInputTokens, outputTokens: res.usage.outputTokens, extraReasoningTokens: res.usage.extraReasoningTokens } : null;
    const tokenCost = computeCost(res.model, totals, { usageReported: !!res.usage });
    const searchCostUsd = Number((res.searches * SEARCH_PRICE_USD[p.provider]).toFixed(4));
    const record = empty(comparables.length ? "completed" : "partial", comparables.length ? null : "לא נמצאו מכירות קודמות שאפשר היה לאמת", {
      provider: p.provider,
      model: res.model,
      searched: res.searched.map((q) => cleanWebText(q, 200)),
      searches: res.searches,
      comparables: [...internal, ...comparables],
      notes: [
        // each search is billed: an overrun is said openly (the provider offers no way to stop it)
        ...(res.searches > maxSearches ? [`הספק ביצע ${res.searches} חיפושים במקום ${maxSearches} שהתבקשו: עלות החיפוש גבוהה מהמתוכנן`] : []),
        ...answer.notes.map((n) => cleanWebText(n, 300)).filter(Boolean).slice(0, 6),
      ],
      droppedUnverified: vetted.dropped,
      costUsd: Number(((tokenCost.costUsd ?? 0) + searchCostUsd).toFixed(6)),
      durationMs: Date.now() - started,
      accessedAt,
    });
    return { record, usage: res.usage, searchCostUsd };
  } catch (err) {
    if (err instanceof JobDeferred || err instanceof LeaseLost || err instanceof CostLimitReached) throw err;
    const reason = err instanceof Error ? err.message : "שגיאה לא ידועה";
    return none(empty("failed", `מחקר המחירים נכשל: ${reason}`.slice(0, 400), { provider: p.provider, model: p.model, comparables: internal, durationMs: Date.now() - started, accessedAt }));
  }
}
