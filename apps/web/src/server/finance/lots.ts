import "server-only";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { canUser } from "../auth/permissions";
import { parseRate, parseShare, sharesAreWhole } from "@/lib/commission";
import { catalogTermsClosed, financeEvents, lockedCatalogIds, need, rateText, requireReason } from "./core";
import { resolveLotTerms, type LotConfig, type LotTerms } from "./terms";

/* ───────────────────────── reading lots with their terms ───────────────────────── */

export interface LotWithTerms {
  lotId: string;
  lotNumber: number;
  title: string;
  catalogId: string;
  members: { itemId: string; inventoryNumber: string; title: string; consignorId: string | null; rate: string | null; source: string | null }[];
  config: LotConfig | null;
  compositionVersion: number;
  terms: LotTerms;
}

export async function lotsWithTerms(where: Prisma.LotWhereInput, tx: Tx = db): Promise<LotWithTerms[]> {
  const lots = await tx.lot.findMany({
    where,
    orderBy: { lotNumber: "asc" },
    select: {
      id: true,
      lotNumber: true,
      title: true,
      catalogId: true,
      compositionVersion: true,
      members: {
        where: { removedAt: null },
        orderBy: { sortOrder: "asc" },
        select: { item: { select: { id: true, inventoryNumber: true, title: true, consignorId: true, commission: { select: { rate: true, source: true } } } } },
      },
    },
  });
  const configs = new Map((await tx.lotCommission.findMany({ where: { lotId: { in: lots.map((l) => l.id) } } })).map((c) => [c.lotId, c]));
  return lots.map((l) => {
    const members = l.members.map((m) => ({
      itemId: m.item.id,
      inventoryNumber: m.item.inventoryNumber,
      title: m.item.title,
      consignorId: m.item.consignorId,
      rate: rateText(m.item.commission?.rate),
      source: m.item.commission?.source ?? null,
    }));
    const c = configs.get(l.id);
    const config: LotConfig | null = c ? { method: c.method, rate: rateText(c.rate), shares: (c.shares as Record<string, string> | null) ?? null, compositionVersion: c.compositionVersion } : null;
    return { lotId: l.id, lotNumber: l.lotNumber, title: l.title, catalogId: l.catalogId, members, config, compositionVersion: l.compositionVersion, terms: resolveLotTerms(members, config, l.compositionVersion) };
  });
}

/* ───────────────────────── the terms of a combined lot ───────────────────────── */

async function lotFor(user: UserPrincipal, lotId: string) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, include: { catalog: true, purchases: { where: { status: "ACTIVE" }, select: { id: true } } } });
  if (!lot) throw notFound("הפריט");
  assertHouse(user, lot.catalog.auctionHouseId);
  return lot;
}

async function lotLock(user: UserPrincipal, lot: Awaited<ReturnType<typeof lotFor>>): Promise<string | null> {
  if (lot.purchases.length || lot.commercialStatus === "SOLD") return "הלוט נמכר";
  return catalogTermsClosed(lot.catalog, await lockedCatalogIds(user.organizationId)) ? `תנאי העמלה של קטלוג ${lot.catalog.number} נעולים` : null;
}

export async function getLotTerms(user: UserPrincipal, lotId: string) {
  need(user, "commission.view");
  const lot = await lotFor(user, lotId);
  const [data] = await lotsWithTerms({ id: lot.id });
  return { ...data!, locked: await lotLock(user, lot), catalogNumber: lot.catalog.number };
}

export const lotTermsSchema = z.object({
  /** null = back to "by the books' own rates" */
  method: z.enum(["LOT_RATE", "SPLIT"]).nullable(),
  rate: z.union([z.string(), z.number()]).nullish(),
  shares: z.record(z.string().uuid(), z.union([z.string(), z.number()])).nullish(),
  compositionVersion: z.number().int(),
  reason: z.string().max(500).nullish(),
});

export async function setLotTerms(user: UserPrincipal, lotId: string, raw: z.input<typeof lotTermsSchema>) {
  need(user, "commission.edit");
  const input = lotTermsSchema.parse(raw);
  const lot = await lotFor(user, lotId);
  const locked = await lotLock(user, lot);
  if (locked) {
    if (!canUser(user, "finance.correct")) throw new AppError("FORBIDDEN", `${locked}. שינוי דורש הרשאת תיקון נתונים נעולים.`);
    requireReason(input.reason, "שינוי תנאים נעולים");
  }
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Lot" WHERE id = ${lotId}::uuid FOR UPDATE`;
    const [now] = await lotsWithTerms({ id: lotId }, tx);
    if (now!.compositionVersion !== input.compositionVersion) throw new AppError("CONFLICT", "הרכב הלוט השתנה בינתיים. פתחו את החלון מחדש.");
    if (now!.members.length < 2) throw new AppError("CONFLICT", "זה לוט של ספר אחד: העמלה שלו היא עמלת הספר");
    let rate: string | null = null;
    let shares: Record<string, string> | null = null;
    try {
      if (input.method === "LOT_RATE") {
        rate = parseRate(input.rate);
        if (rate === null) throw new Error("יש להזין עמלת מוכר ללוט");
      }
      if (input.method === "SPLIT") {
        const ids = now!.members.map((m) => m.itemId);
        shares = Object.fromEntries(ids.map((id) => [id, parseShare(input.shares?.[id])]));
        if (!sharesAreWhole(Object.values(shares))) throw new Error("סך אחוזי החלוקה חייב להיות 100 בדיוק");
      }
    } catch (e) {
      throw new AppError("VALIDATION", (e as Error).message);
    }
    if (input.method === null) await tx.lotCommission.deleteMany({ where: { lotId } });
    else {
      const data = { method: input.method, rate: rate === null ? null : new Prisma.Decimal(rate), shares: shares ? asJson(shares) : Prisma.DbNull, compositionVersion: now!.compositionVersion, setById: user.userId, setAt: new Date() };
      await tx.lotCommission.upsert({ where: { lotId }, create: { lotId, organizationId: user.organizationId, ...data }, update: data });
    }
    await financeEvents(tx, user, [
      { action: "lot.terms_changed", lotId, consignorId: now!.members[0]?.consignorId, before: now!.config, after: { method: input.method, rate, shares }, reason: input.reason?.trim() || null },
    ]);
    const [after] = await lotsWithTerms({ id: lotId }, tx);
    return after!;
  });
}

/* ───────────────────────── readiness and the final lock of a catalog ───────────────────────── */

export interface FinanceIssue {
  lotId: string;
  lotNumber: number;
  title: string;
  message: string;
  href: string;
  /** a combined lot whose terms are decided on the lot */
  combined: boolean;
}

async function catalogFor(user: UserPrincipal, catalogId: string) {
  const catalog = await db.catalog.findFirst({ where: { id: catalogId, organizationId: user.organizationId } });
  if (!catalog) throw notFound("הקטלוג");
  assertHouse(user, catalog.auctionHouseId);
  return catalog;
}

/** Every lot still in the sale: a consignor for each book, a commission for each, a clear rule for each combined lot. */
export async function catalogFinanceIssues(orgId: string, catalogId: string, tx: Tx = db): Promise<FinanceIssue[]> {
  const lots = await lotsWithTerms({ catalogId, organizationId: orgId, mergedIntoLotId: null, assignmentStatus: "ACTIVE" }, tx);
  const issues: FinanceIssue[] = [];
  for (const l of lots) {
    const combined = l.members.length > 1;
    const add = (message: string, href: string) => issues.push({ lotId: l.lotId, lotNumber: l.lotNumber, title: l.title, message, href, combined });
    for (const m of l.members) {
      if (!m.consignorId) add(`ספר ${m.inventoryNumber}: לא משויך מפקיד`, `/inventory/${m.itemId}`);
    }
    if (new Set(l.members.map((m) => m.consignorId)).size > 1) add("ספרי הלוט שייכים למפקידים שונים", `/lots/${l.lotId}`);
    if (!l.terms.ok) {
      const book = l.members.find((m) => m.rate === null) ?? l.members[0]!;
      add(
        l.terms.problem === "MISSING" && combined ? `ספר ${book.inventoryNumber}: חסרה עמלת מוכר` : l.terms.message,
        book.consignorId ? `/consignors/${book.consignorId}?q=${encodeURIComponent(book.inventoryNumber)}` : `/inventory/${book.itemId}`,
      );
    }
  }
  return issues;
}

export async function catalogFinanceStatus(user: UserPrincipal, catalogId: string) {
  need(user, "commission.view");
  const catalog = await catalogFor(user, catalogId);
  const [issues, lock] = await Promise.all([catalogFinanceIssues(user.organizationId, catalogId), db.catalogCommissionLock.findUnique({ where: { catalogId } })]);
  const lockedBy = lock?.lockedById ? await db.user.findUnique({ where: { id: lock.lockedById }, select: { name: true } }) : null;
  return {
    issues,
    lock: lock ? { at: lock.lockedAt.toISOString(), by: lockedBy?.name ?? null } : null,
    closed: catalogTermsClosed(catalog, new Set(lock ? [catalogId] : [])),
  };
}

export async function lockCatalogTerms(user: UserPrincipal, catalogId: string) {
  need(user, "commission.edit");
  await catalogFor(user, catalogId);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Catalog" WHERE id = ${catalogId}::uuid FOR UPDATE`;
    if (await tx.catalogCommissionLock.findUnique({ where: { catalogId } })) return { locked: true };
    const issues = await catalogFinanceIssues(user.organizationId, catalogId, tx);
    if (issues.length) throw new AppError("CONFLICT", `אי אפשר לנעול: ${new Set(issues.map((i) => i.lotId)).size} פריטים אינם מוכנים מבחינה כספית`, { code: "FINANCE_NOT_READY", issues });
    await tx.catalogCommissionLock.create({ data: { catalogId, organizationId: user.organizationId, lockedById: user.userId } });
    await financeEvents(tx, user, [{ action: "catalog.terms_locked", after: { catalogId } }]);
    return { locked: true };
  });
}

export async function unlockCatalogTerms(user: UserPrincipal, catalogId: string, reason: string) {
  need(user, "finance.correct");
  await catalogFor(user, catalogId);
  const why = requireReason(reason, "פתיחת הנעילה");
  await db.$transaction(async (tx) => {
    const r = await tx.catalogCommissionLock.deleteMany({ where: { catalogId } });
    if (r.count) await financeEvents(tx, user, [{ action: "catalog.terms_unlocked", after: { catalogId }, reason: why }]);
  });
  return { locked: false };
}

/** For the upload to the auction site: which lots have a financial problem (a sentence only, never a rate). */
export async function commissionProblems(orgId: string, lotIds: string[]): Promise<Map<string, { message: string; href: string }>> {
  const lots = await lotsWithTerms({ id: { in: lotIds }, organizationId: orgId });
  const out = new Map<string, { message: string; href: string }>();
  for (const l of lots) {
    if (l.terms.ok) continue;
    const book = l.members.find((m) => m.rate === null) ?? l.members[0];
    out.set(l.lotId, { message: l.terms.message, href: book?.consignorId ? `/consignors/${book.consignorId}?q=${encodeURIComponent(book.inventoryNumber)}` : `/lots/${l.lotId}` });
  }
  return out;
}
