import "server-only";
import type { Job } from "@prisma/client";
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

/*
 * The suggested starting price of a lot: made from past sales, kept with the sales it stands on, shown next to the
 * price. It never writes a price: a person picks it (or not), and the lot's price history says so.
 */

// one search at a time for the whole server, with a pause: the platform is somebody else's
const search = politeSearch(fetchSearch);

export async function runPriceSuggestionJob(job: Job) {
  const { lotId, auto } = job.payload as { lotId: string; auto?: boolean };
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: job.organizationId }, select: { id: true, mergedIntoLotId: true, assignmentStatus: true, members: { where: { removedAt: null }, orderBy: { sortOrder: "asc" }, take: 1, select: { inventoryItemId: true } } } });
  if (!lot || lot.mergedIntoLotId || lot.assignmentStatus !== "ACTIVE" || !lot.members[0]) return;
  const source = await pricingTextOfLot(db, lotId);
  // an approval of a text that was already priced costs nothing again
  if (auto && (await db.lotPriceSuggestion.count({ where: { lotId, status: "DONE", textHash: source.textHash } }))) return;
  const running = await db.lotPriceSuggestion.findFirst({ where: { lotId, status: { in: ["QUEUED", "RUNNING"] } }, orderBy: { createdAt: "desc" }, select: { id: true } });
  const row = running
    ? await db.lotPriceSuggestion.update({ where: { id: running.id }, data: { status: "RUNNING" } })
    : await db.lotPriceSuggestion.create({ data: { organizationId: job.organizationId, lotId, status: "RUNNING", createdById: job.createdById } });

  let cost = 0;
  let model: string | null = null;
  try {
    const settings = await getAiSettings(job.organizationId);
    model = settings.cfg.BOOK_AI_PROVIDER === "gemini" ? settings.cfg.BOOK_AI_GEMINI_MODEL : settings.cfg.BOOK_AI_OPENAI_MODEL;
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
    const result = await suggestPrice(source.text, { llm, search });
    await db.lotPriceSuggestion.update({ where: { id: row.id }, data: { status: "DONE", textHash: source.textHash, openingUsd: result.openingUsd, confidence: result.confidence, result: result as object, model, costUsd: cost, error: null, finishedAt: new Date() } });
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
  const done = rows.find((r) => r.status === "DONE") ?? null;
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

/** The latest finished suggestion of each lot, for the catalog table. */
export async function latestSuggestions(lotIds: string[]) {
  const rows = await db.lotPriceSuggestion.findMany({ where: { lotId: { in: lotIds }, status: "DONE" }, orderBy: { createdAt: "desc" }, select: { lotId: true, openingUsd: true, confidence: true } });
  const out = new Map<string, { openingUsd: string; confidence: string | null }>();
  for (const r of rows) if (!out.has(r.lotId) && r.openingUsd) out.set(r.lotId, { openingUsd: money(r.openingUsd)!, confidence: r.confidence });
  return out;
}
