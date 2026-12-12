import "server-only";
import type { Job, LotPriceSuggestion } from "@prisma/client";
import { z } from "zod";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { log } from "../log";
import type { UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { JobDeferred, LeaseLost } from "../jobs/queue";
import { focusedCall } from "../ai/focused-call";
import { getAiSettings } from "../ai/settings";
import { fetchSearch, politeSearch, suggestPrice, type Llm, type PriceSuggestionResult } from "../pricing/core";
import { pricingTextOfLot } from "../pricing/lot-text";
import { requestPriceSuggestion } from "./price-suggestion-request";
import { money, setStartingPrice } from "./lot-pricing";
import { isLotTextApproved } from "./lot-approval-state";

/*
 * The suggested starting price of a lot: made from past sales, kept with the sales it stands on, shown next to the
 * price. It never writes a price: a person picks it (or not), and the lot's price history says so.
 */

// one search at a time for the whole server, with a pause: the platform is somebody else's
const search = politeSearch(fetchSearch);

type Source = Awaited<ReturnType<typeof pricingTextOfLot>>;
type Row = LotPriceSuggestion;
const sourceOf = (r: Row) => (r.result as unknown as PriceSuggestionResult | null)?.source ?? null;
const sameBooks = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * The newest finished suggestion of these BOOKS, in whichever lot it was made: moving to another catalog opens a new
 * lot, and the price check is not paid again for it. One made from this very text is preferred.
 */
async function earlierSuggestion(organizationId: string, source: Source): Promise<Row | null> {
  const rows = await db.lotPriceSuggestion.findMany({ where: { organizationId, status: "DONE", lot: { members: { some: { inventoryItemId: { in: source.books } } } } }, orderBy: { createdAt: "desc" }, take: 40 });
  const mine = rows.filter((r) => r.textHash === source.textHash || (sourceOf(r) && sameBooks(sourceOf(r)!.books, source.books)));
  return mine.find((r) => r.textHash === source.textHash) ?? mine[0] ?? null;
}

/** The suggestion as this lot's own (no cost: nothing was asked again). Keeps the date it was really made. */
async function carry(row: Row, lotId: string, textHash: string | null) {
  if (row.lotId === lotId) return db.lotPriceSuggestion.update({ where: { id: row.id }, data: { textHash } });
  const { id: _id, lotId: _lot, textHash: _hash, costUsd: _cost, result, ...kept } = row;
  return db.lotPriceSuggestion.create({ data: { ...kept, lotId, textHash, costUsd: 0, result: result ?? undefined } });
}

const plain = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const CHANGE_RULES = `מחיר פתיחה למכירה פומבית נקבע לפי הנוסח הקודם של פריט. לפניך הנוסח הקודם והנוסח החדש. קבע אם השינוי משנה עובדה שמשפיעה על המחיר: זהות הספר, מהדורה, שנה או מקום דפוס, ייחוס או בעלות, חתימה, הקדשה, הגהות, מצב, שלמות, מספר הספרים. תיקוני ניסוח, כתיב, פיסוק, סדר, רקע על המחבר או מילות שבח אינם משנים את המחיר. החזר JSON בלבד.`;

export async function runPriceSuggestionJob(job: Job) {
  const { lotId, auto } = job.payload as { lotId: string; auto?: boolean };
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: job.organizationId }, include: { members: { where: { removedAt: null }, orderBy: { sortOrder: "asc" }, include: { item: { select: { reviewStatus: true } } } } } });
  if (!lot || lot.mergedIntoLotId || lot.assignmentStatus !== "ACTIVE" || !lot.members[0]) return;
  // by itself only for what was approved: a book's details, or a combined lot's own text
  if (auto && !(lot.members.length > 1 ? isLotTextApproved(lot) : lot.members[0].item.reviewStatus === "APPROVED")) return;
  const source = await pricingTextOfLot(db, lotId);
  const earlier = auto ? await earlierSuggestion(job.organizationId, source) : null;
  if (earlier?.textHash === source.textHash) {
    await carry(earlier, lotId, source.textHash);
    return;
  }

  let cost = 0;
  const base = await getAiSettings(job.organizationId);
  // the price check reads dozens of past sales: it has a model of its own ("הגדרות AI"), whatever the book analysis uses
  const settings = base.cfg.BOOK_AI_PROVIDER === "gemini" ? { ...base, cfg: { ...base.cfg, BOOK_AI_GEMINI_MODEL: base.pipeline.pricing.model, BOOK_AI_GEMINI_THINKING: "low" } } : base;
  const model = settings.cfg.BOOK_AI_PROVIDER === "gemini" ? settings.cfg.BOOK_AI_GEMINI_MODEL : settings.cfg.BOOK_AI_OPENAI_MODEL;
  const llm: Llm = async <T>(a: Parameters<Llm>[0]) => {
    const res = await focusedCall<unknown>({
      organizationId: job.organizationId,
      itemId: lot.members[0]!.inventoryItemId,
      settings,
      purpose: "price",
      category: "analysis",
      job,
      request: { instructions: a.instructions, userText: a.userText, images: [], schemaName: `price_${a.stage}`, schema: a.schema, maxOutputTokens: a.maxOutputTokens, temperature: 0 },
      validator: z.unknown(),
    });
    cost += res.costUsd ?? 0;
    return res.value as T;
  };

  // the text changed since it was priced: a small question first, whether the change can move the price at all
  const before = earlier ? sourceOf(earlier) : null;
  if (before) {
    const now = source.text;
    let significant = plain(before.headline + " " + before.description) !== plain(now.headline + " " + now.description);
    if (significant) {
      try {
        const answer = await llm<{ significant?: boolean }>({ stage: "queries", instructions: CHANGE_RULES, userText: JSON.stringify({ before: { headline: before.headline, description: before.description }, after: { headline: now.headline, description: now.description } }), schema: { type: "object", properties: { significant: { type: "boolean" } }, required: ["significant"], additionalProperties: false }, maxOutputTokens: 1000 });
        significant = answer.significant !== false;
      } catch (err) {
        if (err instanceof JobDeferred || err instanceof LeaseLost) throw err;
        log.warn("price change check failed", { lotId, err });
      }
    }
    if (!significant) {
      // the suggestion stands; the text it was priced from is kept, so small changes cannot add up unseen
      await carry(earlier!, lotId, source.textHash);
      return;
    }
  }

  const running = await db.lotPriceSuggestion.findFirst({ where: { lotId, status: { in: ["QUEUED", "RUNNING"] } }, orderBy: { createdAt: "desc" }, select: { id: true } });
  const row = running
    ? await db.lotPriceSuggestion.update({ where: { id: running.id }, data: { status: "RUNNING" } })
    : await db.lotPriceSuggestion.create({ data: { organizationId: job.organizationId, lotId, status: "RUNNING", createdById: job.createdById } });
  try {
    const result = await suggestPrice(source.text, { llm, search });
    result.source = { headline: source.text.headline, description: source.text.description, books: source.books };
    await db.lotPriceSuggestion.update({ where: { id: row.id }, data: { status: "DONE", textHash: source.textHash, openingUsd: result.openingUsd, confidence: result.confidence, result: result as object, model, costUsd: cost, error: null, createdAt: new Date(), finishedAt: new Date() } });
  } catch (err) {
    if (err instanceof JobDeferred || err instanceof LeaseLost) {
      await db.lotPriceSuggestion.update({ where: { id: row.id }, data: { status: "QUEUED" } });
      throw err;
    }
    log.warn("price suggestion failed", { lotId, err });
    // never retried by itself: a retry would search and pay again
    await db.lotPriceSuggestion.update({ where: { id: row.id }, data: { status: "FAILED", error: (err instanceof Error ? err.message : String(err)).slice(0, 300), model, costUsd: cost, finishedAt: new Date() } });
  }
}

async function lotForUser(user: UserPrincipal, lotId: string) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, include: { catalog: true } });
  if (!lot) throw notFound("הפריט");
  assertHouse(user, lot.catalog.auctionHouseId);
  return lot;
}

/** The last finished suggestion with its sales, whether one is on its way, and whether the price was picked from it. */
export async function priceSuggestionOfLot(user: UserPrincipal, lotId: string) {
  const lot = await lotForUser(user, lotId);
  const [rows, queued, lastEvent] = await Promise.all([
    db.lotPriceSuggestion.findMany({ where: { lotId }, orderBy: { createdAt: "desc" }, take: 10 }),
    db.job.count({ where: { type: "PRICE_SUGGEST", status: { in: ["QUEUED", "RUNNING"] }, payload: { path: ["lotId"], equals: lotId } } }),
    db.lotPriceEvent.findFirst({ where: { lotId }, orderBy: { createdAt: "desc" } }),
  ]);
  let done = rows.find((r) => r.status === "DONE") ?? null;
  if (!done && lot.assignmentStatus === "ACTIVE" && !lot.mergedIntoLotId) {
    const source = await pricingTextOfLot(db, lotId);
    const earlier = await earlierSuggestion(user.organizationId, source);
    // carried with its own hash: a changed text is still shown as changed
    if (earlier) done = await carry(earlier, lotId, earlier.textHash);
  }
  const failed = rows[0]?.status === "FAILED" ? rows[0].error : null;
  const stale = done?.textHash ? (await pricingTextOfLot(db, lotId)).textHash !== done.textHash : false;
  const data = lastEvent?.data as { source?: string; suggestionId?: string } | null;
  return {
    price: money(lot.startingPrice),
    priceVersion: lot.priceVersion,
    pending: queued > 0,
    error: failed,
    suggestion: done
      ? {
          id: done.id,
          openingUsd: money(done.openingUsd)!,
          confidence: done.confidence,
          at: done.createdAt.toISOString(),
          stale,
          chosen: data?.source === "suggestion" && data.suggestionId === done.id,
          result: done.result as unknown as PriceSuggestionResult,
        }
      : null,
  };
}

export const suggestionActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("run") }),
  z.object({ action: z.literal("choose"), suggestionId: z.string().uuid(), expectedVersion: z.number().int().min(0) }),
  z.object({ action: z.literal("unchoose"), expectedVersion: z.number().int().min(0) }),
]);

export async function actOnPriceSuggestion(user: UserPrincipal, lotId: string, input: z.infer<typeof suggestionActionSchema>) {
  await lotForUser(user, lotId);
  if (input.action === "run") {
    await requestPriceSuggestion(user.organizationId, lotId, user.userId, { auto: false });
  } else if (input.action === "choose") {
    const s = await db.lotPriceSuggestion.findFirst({ where: { id: input.suggestionId, lotId, status: "DONE" } });
    if (!s?.openingUsd) throw notFound("ההצעה");
    const price = money(s.openingUsd)!;
    await setStartingPrice(user, lotId, { price, expectedVersion: input.expectedVersion, note: "נבחרה הצעת המערכת" }, { source: "suggestion", suggestionId: s.id, suggested: price });
  } else {
    // back to the price that was there before the suggestion was picked
    const last = await db.lotPriceEvent.findFirst({ where: { lotId }, orderBy: { createdAt: "desc" } });
    if ((last?.data as { source?: string } | null)?.source !== "suggestion") throw new AppError("CONFLICT", "המחיר שונה מאז שנבחרה ההצעה: אפשר לערוך אותו ידנית");
    await setStartingPrice(user, lotId, { price: money(last!.previous), expectedVersion: input.expectedVersion, note: "בוטלה הבחירה בהצעת המערכת" });
  }
  return priceSuggestionOfLot(user, lotId);
}
