import "server-only";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { asJson } from "../json";
import type { Principal, UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { addMoney, cmpMoney, parseUsd, subMoney } from "@/lib/money";
import { divideHammer, splitHammer } from "@/lib/commission";
import { matchesTokens, searchTokens } from "@/lib/search-text";
import { orderLedger } from "../services/sales";
import { financeEvents, need, rateText, requireReason } from "./core";
import { lotsWithTerms } from "./lots";

/*
 * What a consignor is owed for one sale. The figures come from the recorded hammer prices only (never a starting price
 * or a valuation). A settlement is a SNAPSHOT: names, rates and amounts are copied, and after approval nothing rewrites
 * it - a correction is a signed adjustment with a reason.
 *
 *   owed to the consignor = net of the sold lines + adjustments;   balance = owed − payments recorded
 */

/** sales in AVOT are in US dollars (lib/money.ts); every financial record still carries its currency */
export const SALE_CURRENCY = "USD";

export type PaymentState = "UNPAID" | "PARTIAL" | "PAID";
export const PAYMENT_STATE_LABEL: Record<PaymentState, string> = { UNPAID: "טרם שולם", PARTIAL: "שולם חלקית", PAID: "שולם במלואו" };
export const SETTLEMENT_STATUS_LABEL = { DRAFT: "טיוטה", APPROVED: "מאושרת", CANCELLED: "מבוטלת" } as const;

const money = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : d.toFixed(2));
const dec = (v: string | null) => (v === null ? null : new Prisma.Decimal(v));

/* ───────────────────────── calculating the lines ───────────────────────── */

export interface Book {
  itemId: string;
  inventoryNumber: string;
  title: string;
  rate: string | null;
  source: string | null;
}

export interface Line {
  sold: boolean;
  lotId: string;
  lotNumber: number;
  purchaseId: string | null;
  inventoryItemId: string | null;
  inventoryNumber: string;
  title: string;
  startingPrice: string | null;
  hammerPrice: string | null;
  sharePct: string | null;
  rate: string | null;
  rateSource: string | null;
  commissionAmount: string | null;
  netAmount: string | null;
  buyerPremium: string | null;
  books: Book[];
}

/** consignorId → the lines of this sale that no approved settlement has counted yet */
async function calculate(orgId: string, catalogId: string, tx: Tx, onlyConsignor?: string, includeSettled = false): Promise<Map<string, Line[]>> {
  const [purchases, unsold, counted] = await Promise.all([
    tx.purchase.findMany({
      where: { organizationId: orgId, catalogId, status: "ACTIVE", lotId: { not: null } },
      select: { id: true, lotId: true, hammerPrice: true, buyerPremium: true, startingPriceAtSale: true },
    }),
    tx.lot.findMany({ where: { organizationId: orgId, catalogId, mergedIntoLotId: null, commercialStatus: "UNSOLD" }, select: { id: true, startingPrice: true } }),
    tx.settlementLine.findMany({ where: { active: true, sold: true, settlement: { organizationId: orgId, catalogId, status: "APPROVED" } }, select: { purchaseId: true } }),
  ]);
  const done = new Set(includeSettled ? [] : counted.map((c) => c.purchaseId));
  const soldLots = new Set(purchases.map((p) => p.lotId!));
  const open = purchases.filter((p) => !done.has(p.id));
  const wanted = [...open.map((p) => p.lotId!), ...unsold.filter((l) => !soldLots.has(l.id)).map((l) => l.id)];
  const lots = new Map((await lotsWithTerms({ id: { in: wanted } }, tx)).map((l) => [l.lotId, l]));
  const out = new Map<string, Line[]>();
  const push = (consignorId: string, line: Line) => {
    if (onlyConsignor && consignorId !== onlyConsignor) return;
    (out.get(consignorId) ?? out.set(consignorId, []).get(consignorId)!).push(line);
  };

  for (const p of open) {
    const lot = lots.get(p.lotId!);
    const consignorId = lot?.members[0]?.consignorId;
    const hammer = money(p.hammerPrice);
    if (!lot || !consignorId || hammer === null) continue;
    const books: Book[] = lot.members.map((m) => ({ itemId: m.itemId, inventoryNumber: m.inventoryNumber, title: m.title, rate: m.rate, source: m.source }));
    const base = { sold: true, lotId: lot.lotId, lotNumber: lot.lotNumber, purchaseId: p.id, startingPrice: money(p.startingPriceAtSale) };
    const t = lot.terms;
    if (t.ok && t.mode === "SPLIT") {
      // one line per book: its agreed part of the hammer price at its own rate; the parts add up exactly
      const parts = divideHammer(hammer, t.parts.map((x) => x.share));
      t.parts.forEach((part, i) => {
        const book = books.find((b) => b.itemId === part.itemId)!;
        const s = splitHammer(parts[i]!, part.rate);
        push(consignorId, { ...base, inventoryItemId: book.itemId, inventoryNumber: book.inventoryNumber, title: book.title, hammerPrice: parts[i]!, sharePct: part.share, rate: part.rate, rateSource: book.source, commissionAmount: s.commission, netAmount: s.net, buyerPremium: i === 0 ? money(p.buyerPremium) : null, books: [book] });
      });
    } else {
      // one money line for the whole lot: a combined lot is counted once
      const rate = t.ok && t.mode === "RATE" ? t.rate : null;
      const s = rate === null ? null : splitHammer(hammer, rate);
      const single = books.length === 1 ? books[0]! : null;
      push(consignorId, {
        ...base,
        inventoryItemId: single?.itemId ?? null,
        inventoryNumber: books.map((b) => b.inventoryNumber).join(", "),
        title: single ? single.title : lot.title,
        hammerPrice: hammer,
        sharePct: null,
        rate,
        rateSource: t.ok && t.mode === "RATE" && t.from === "LOT" ? "LOT" : (single?.source ?? books[0]?.source ?? null),
        commissionAmount: s?.commission ?? null,
        netAmount: s?.net ?? null,
        buyerPremium: money(p.buyerPremium),
        books,
      });
    }
  }
  for (const u of unsold) {
    const lot = lots.get(u.id);
    const consignorId = lot?.members[0]?.consignorId;
    if (!lot || !consignorId || soldLots.has(u.id)) continue;
    const books: Book[] = lot.members.map((m) => ({ itemId: m.itemId, inventoryNumber: m.inventoryNumber, title: m.title, rate: m.rate, source: m.source }));
    push(consignorId, {
      sold: false, lotId: lot.lotId, lotNumber: lot.lotNumber, purchaseId: null,
      inventoryItemId: books.length === 1 ? books[0]!.itemId : null,
      inventoryNumber: books.map((b) => b.inventoryNumber).join(", "),
      title: books.length === 1 ? books[0]!.title : lot.title,
      startingPrice: money(u.startingPrice), hammerPrice: null, sharePct: null, rate: null, rateSource: null, commissionAmount: null, netAmount: null, buyerPremium: null, books,
    });
  }
  for (const lines of out.values()) lines.sort((a, b) => a.lotNumber - b.lotNumber || a.inventoryNumber.localeCompare(b.inventoryNumber));
  return out;
}

/** the lines of every sold lot of the sale (the accounts page): all of them, or only those no approved settlement has counted */
export const calculateAll = (orgId: string, catalogId: string, tx: Tx, opts: { onlyOpen?: boolean } = {}) => calculate(orgId, catalogId, tx, undefined, !opts.onlyOpen);

const totalsOf = (lines: Line[]) => {
  const sold = lines.filter((l) => l.sold);
  return {
    hammerTotal: addMoney(...sold.map((l) => l.hammerPrice)),
    commissionTotal: addMoney(...sold.map((l) => l.commissionAmount)),
    netTotal: addMoney(...sold.map((l) => l.netAmount)),
    unresolved: sold.filter((l) => l.commissionAmount === null).length,
  };
};

/** what makes two calculations the same: the money, not the order of the fields */
const signature = (lines: { sold: boolean; lotId: string; purchaseId: string | null; inventoryItemId: string | null; hammerPrice: string | null; rate: string | null }[]) =>
  lines.map((l) => [l.sold, l.lotId, l.purchaseId, l.inventoryItemId, l.hammerPrice, l.rate === null ? null : Number(l.rate)].join("|")).sort().join("\n");

const lineData = (l: Line) => ({
  sold: l.sold,
  lotId: l.lotId,
  lotNumber: l.lotNumber,
  purchaseId: l.purchaseId,
  inventoryItemId: l.inventoryItemId,
  inventoryNumber: l.inventoryNumber,
  title: l.title,
  startingPrice: dec(l.startingPrice),
  hammerPrice: dec(l.hammerPrice),
  sharePct: dec(l.sharePct),
  rate: dec(l.rate),
  rateSource: l.rateSource,
  commissionAmount: dec(l.commissionAmount),
  netAmount: dec(l.netAmount),
  buyerPremium: dec(l.buyerPremium),
  books: asJson(l.books),
});

/* ───────────────────────── creating / refreshing drafts ───────────────────────── */

async function catalogOf(user: UserPrincipal, catalogId: string) {
  const c = await db.catalog.findFirst({ where: { id: catalogId, organizationId: user.organizationId }, include: { auctionHouse: true } });
  if (!c) throw notFound("הקטלוג");
  assertHouse(user, c.auctionHouseId);
  return c;
}

/**
 * Creates or recalculates the DRAFT of every consignor who sold something in this sale. Running it again gives the same
 * drafts, never a second one (one draft per consignor and sale, and a sale already in an approved settlement is skipped).
 */
export async function buildDraftsTx(tx: Tx, principal: Principal, catalog: { id: string; number: string; name: string; saleDate: Date | null; auctionHouseId: string; auctionHouse: { name: string } }, onlyConsignor?: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"settlement:" + catalog.id}))`;
  const userId = principal.kind === "user" ? principal.userId : null;
  const calc = await calculate(principal.organizationId, catalog.id, tx, onlyConsignor);
  const existing = await tx.settlement.findMany({ where: { organizationId: principal.organizationId, catalogId: catalog.id, ...(onlyConsignor ? { consignorId: onlyConsignor } : {}) }, include: { lines: true } });
  const out: string[] = [];
  const ids = new Set([...calc.keys(), ...existing.filter((s) => s.status === "DRAFT").map((s) => s.consignorId)]);
  for (const consignorId of ids) {
    const lines = calc.get(consignorId) ?? [];
    const draft = existing.find((s) => s.consignorId === consignorId && s.status === "DRAFT");
    if (!lines.some((l) => l.sold)) {
      // nothing sold that is not already settled: there is nothing to owe, so no draft
      if (draft) {
        await tx.settlement.update({ where: { id: draft.id }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: userId, cancelReason: "אין עוד מכירות להתחשבנות" } });
        await tx.settlementLine.updateMany({ where: { settlementId: draft.id }, data: { active: false } });
      }
      continue;
    }
    const totals = totalsOf(lines);
    if (draft) {
      out.push(draft.id);
      const before = draft.lines.map((l) => ({ ...l, hammerPrice: money(l.hammerPrice), rate: rateText(l.rate) }));
      if (signature(before) === signature(lines)) continue;
    }
    const [consignor, agreement, count] = await Promise.all([
      tx.consignor.findUniqueOrThrow({ where: { id: consignorId }, select: { name: true } }),
      tx.consignorAgreement.findUnique({ where: { consignorId } }),
      tx.settlement.aggregate({ where: { consignorId, catalogId: catalog.id, currency: SALE_CURRENCY }, _max: { number: true } }),
    ]);
    const head = {
      ...totals,
      agreementVersion: agreement?.version ?? null,
      consignorName: consignor.name,
      catalogNumber: catalog.number,
      catalogName: catalog.name,
      saleDate: catalog.saleDate,
      houseName: catalog.auctionHouse.name,
    };
    // a sale that is listed in another draft (its book changed consignor) moves here: a sale is counted once
    await tx.settlementLine.deleteMany({ where: { purchaseId: { in: lines.flatMap((l) => (l.purchaseId ? [l.purchaseId] : [])) }, settlement: { status: "DRAFT", ...(draft ? { id: { not: draft.id } } : {}) } } });
    let id: string;
    if (draft) {
      await tx.settlementLine.deleteMany({ where: { settlementId: draft.id } });
      await tx.settlement.update({ where: { id: draft.id }, data: { ...head, version: { increment: 1 }, lines: { create: lines.map(lineData) } } });
      id = draft.id;
    } else {
      const s = await tx.settlement.create({
        data: { organizationId: principal.organizationId, consignorId, catalogId: catalog.id, auctionHouseId: catalog.auctionHouseId, currency: SALE_CURRENCY, number: (count._max.number ?? 0) + 1, createdById: userId, ...head, lines: { create: lines.map(lineData) } },
      });
      id = s.id;
      out.push(id);
    }
    await financeEvents(tx, principal, [{ action: draft ? "settlement.recalculated" : "settlement.created", consignorId, settlementId: id, after: totals }]);
  }
  return out;
}

export const generateSchema = z.object({ catalogId: z.string().uuid(), consignorId: z.string().uuid().nullish() });

export async function generateSettlements(user: UserPrincipal, raw: z.input<typeof generateSchema>) {
  need(user, "settlement.approve");
  const input = generateSchema.parse(raw);
  const catalog = await catalogOf(user, input.catalogId);
  if (!catalog.saleFinishedAt) throw new AppError("CONFLICT", "התחשבנות מחושבת אחרי ״סיום מכירה״ של הקטלוג");
  const ids = await db.$transaction((tx) => buildDraftsTx(tx, user, catalog, input.consignorId ?? undefined), { timeout: 120_000 });
  return { ids };
}

/** sales that are finished and still hold results no settlement counted */
export async function salesAwaitingSettlement(user: UserPrincipal) {
  need(user, "settlement.approve");
  const catalogs = await db.catalog.findMany({
    where: { organizationId: user.organizationId, saleFinishedAt: { not: null }, ...(user.houseIds ? { auctionHouseId: { in: user.houseIds } } : {}) },
    select: { id: true, number: true, name: true, saleDate: true, auctionHouse: { select: { name: true } } },
    orderBy: { saleFinishedAt: "desc" },
    take: 200,
  });
  if (!catalogs.length) return [];
  const [purchases, lines] = await Promise.all([
    db.purchase.findMany({ where: { catalogId: { in: catalogs.map((c) => c.id) }, status: "ACTIVE", lotId: { not: null }, hammerPrice: { not: null } }, select: { id: true, catalogId: true } }),
    db.settlementLine.findMany({ where: { active: true, sold: true, settlement: { organizationId: user.organizationId } }, select: { purchaseId: true } }),
  ]);
  const counted = new Set(lines.map((l) => l.purchaseId));
  return catalogs
    .map((c) => ({ id: c.id, label: `${c.auctionHouse.name} · קטלוג ${c.number} · ${c.name}`, open: purchases.filter((p) => p.catalogId === c.id && !counted.has(p.id)).length }))
    .filter((c) => c.open > 0);
}

/* ───────────────────────── reading ───────────────────────── */

export const settlementFilterSchema = z
  .object({ q: z.string().max(200), consignorId: z.string().uuid(), catalogId: z.string().uuid(), houseId: z.string().uuid(), currency: z.string().max(3), status: z.enum(["DRAFT", "APPROVED", "CANCELLED"]), payment: z.enum(["UNPAID", "PARTIAL", "PAID"]), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
  .partial();
export type SettlementFilter = z.infer<typeof settlementFilterSchema>;

export function paymentState(owed: string, paid: string): PaymentState {
  if (cmpMoney(paid, "0.00") <= 0) return cmpMoney(owed, "0.00") <= 0 ? "PAID" : "UNPAID";
  return cmpMoney(paid, owed) >= 0 ? "PAID" : "PARTIAL";
}

const headInclude = { lines: { select: { sold: true, books: true } }, payments: { select: { amount: true, status: true } }, adjustments: { select: { amount: true } } } as const;
type HeadRow = Prisma.SettlementGetPayload<{ include: typeof headInclude }>;

function summary(s: HeadRow) {
  const adjustments = addMoney(...s.adjustments.map((a) => a.amount.toFixed(2)));
  const paid = addMoney(...s.payments.filter((p) => p.status === "RECORDED").map((p) => p.amount.toFixed(2)));
  const owed = addMoney(s.netTotal.toFixed(2), adjustments);
  return {
    id: s.id,
    number: s.number,
    version: s.version,
    status: s.status,
    currency: s.currency,
    consignorId: s.consignorId,
    consignorName: s.consignorName,
    catalogId: s.catalogId,
    catalogNumber: s.catalogNumber,
    catalogName: s.catalogName,
    houseName: s.houseName,
    saleDate: s.saleDate?.toISOString().slice(0, 10) ?? null,
    soldItems: s.lines.filter((l) => l.sold).reduce((a, l) => a + ((l.books as unknown as Book[])?.length || 1), 0),
    hammerTotal: s.hammerTotal.toFixed(2),
    commissionTotal: s.commissionTotal.toFixed(2),
    netTotal: s.netTotal.toFixed(2),
    adjustments,
    owed,
    paid,
    balance: subMoney(owed, paid),
    unresolved: s.unresolved,
    payment: paymentState(owed, paid),
    createdAt: s.createdAt.toISOString(),
    approvedAt: s.approvedAt?.toISOString() ?? null,
  };
}
export type SettlementSummary = ReturnType<typeof summary>;

/** Totals apart for every currency. Cancelled settlements count for nothing; drafts are shown apart from approved. */
export function totalsByCurrency(rows: SettlementSummary[]) {
  const currencies = [...new Set(rows.filter((r) => r.status !== "CANCELLED").map((r) => r.currency))].sort();
  return currencies.map((currency) => {
    const all = rows.filter((r) => r.currency === currency && r.status !== "CANCELLED");
    const approved = all.filter((r) => r.status === "APPROVED");
    return {
      currency,
      hammer: addMoney(...all.map((r) => r.hammerTotal)),
      commission: addMoney(...all.map((r) => r.commissionTotal)),
      owed: addMoney(...all.map((r) => r.owed)),
      paid: addMoney(...approved.map((r) => r.paid)),
      /** only approved settlements are a debt to be paid */
      balance: addMoney(...approved.map((r) => r.balance)),
      drafts: all.length - approved.length,
    };
  });
}

export async function listSettlements(user: UserPrincipal, f: SettlementFilter = {}) {
  need(user, "settlement.view");
  const rows = await db.settlement.findMany({
    where: {
      organizationId: user.organizationId,
      AND: [user.houseIds ? { auctionHouseId: { in: user.houseIds } } : {}],
      ...(f.consignorId ? { consignorId: f.consignorId } : {}),
      ...(f.catalogId ? { catalogId: f.catalogId } : {}),
      ...(f.houseId ? { auctionHouseId: f.houseId } : {}),
      ...(f.currency ? { currency: f.currency } : {}),
      ...(f.status ? { status: f.status } : {}),
      ...(f.from || f.to ? { saleDate: { ...(f.from ? { gte: new Date(f.from) } : {}), ...(f.to ? { lte: new Date(f.to) } : {}) } } : {}),
    },
    include: headInclude,
    orderBy: [{ createdAt: "desc" }],
    take: 20000,
  });
  const words = searchTokens(f.q);
  const all = rows
    .map(summary)
    .filter((s) => !f.payment || (s.status !== "CANCELLED" && s.payment === f.payment))
    .filter((s) => !words.length || matchesTokens([s.consignorName, s.catalogName, s.catalogNumber, s.houseName], f.q!));
  return { settlements: all, totals: totalsByCurrency(all) };
}

async function load(user: UserPrincipal, id: string, tx: Tx = db) {
  const s = await tx.settlement.findFirst({ where: { id, organizationId: user.organizationId } });
  if (!s) throw notFound("ההתחשבנות");
  assertHouse(user, s.auctionHouseId);
  return s;
}

export async function getSettlement(user: UserPrincipal, id: string) {
  need(user, "settlement.view");
  await load(user, id);
  const s = await db.settlement.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: [{ lotNumber: "asc" }, { inventoryNumber: "asc" }] }, payments: { orderBy: { createdAt: "asc" } }, adjustments: { orderBy: { createdAt: "asc" } } } });
  const purchaseIds = [...new Set(s.lines.flatMap((l) => (l.purchaseId ? [l.purchaseId] : [])))];
  const purchases = await db.purchase.findMany({ where: { id: { in: purchaseIds } }, select: { id: true, status: true, orderId: true, hammerPrice: true } });
  // was the buyer's money received? from the payments recorded against the buyer's order; never assumed
  const ledgers = new Map(await Promise.all([...new Set(purchases.flatMap((p) => (p.orderId ? [p.orderId] : [])))].map(async (o) => [o, await orderLedger(db, o)] as const)));
  const collectedOf = (purchaseId: string | null) => {
    const p = purchases.find((x) => x.id === purchaseId);
    return !!p?.orderId && ledgers.get(p.orderId)?.purchases.find((x) => x.id === p.id)?.status === "PAID";
  };
  const itemIds = s.lines.flatMap((l) => (l.books as unknown as Book[]).map((b) => b.itemId));
  const [thumbs, users] = await Promise.all([
    db.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, primaryAssetId: true, assets: { where: { deletedAt: null, thumbKey: { not: null } }, select: { id: true }, take: 1, orderBy: [{ category: "asc" }, { sortOrder: "asc" }] } } }),
    db.user.findMany({ where: { id: { in: [...s.payments.flatMap((p) => [p.recordedById, p.voidedById]), ...s.adjustments.map((a) => a.createdById), s.approvedById].filter((x): x is string => !!x) } }, select: { id: true, name: true } }),
  ]);
  const thumbOf = (id: string | undefined) => {
    const t = thumbs.find((x) => x.id === id);
    return t?.primaryAssetId ?? t?.assets[0]?.id ?? null;
  };
  const nameOf = (id: string | null) => users.find((u) => u.id === id)?.name ?? null;

  // an approved snapshot is not rewritten: what happened to the sale since is pointed out, to be settled by an adjustment
  const warnings: string[] = [];
  if (s.status === "APPROVED") {
    for (const pid of purchaseIds) {
      const p = purchases.find((x) => x.id === pid);
      const lines = s.lines.filter((l) => l.purchaseId === pid);
      if (!p || p.status !== "ACTIVE") warnings.push(`פריט ${lines[0]!.lotNumber}: המכירה בוטלה אחרי אישור ההתחשבנות`);
      else if (p.hammerPrice && cmpMoney(p.hammerPrice.toFixed(2), addMoney(...lines.map((l) => money(l.hammerPrice)))) !== 0) warnings.push(`פריט ${lines[0]!.lotNumber}: מחיר הפטיש שונה אחרי אישור ההתחשבנות`);
    }
  }

  const lines = s.lines.map((l) => {
    const books = l.books as unknown as Book[];
    return {
      id: l.id,
      sold: l.sold,
      lotNumber: l.lotNumber,
      lotId: l.lotId,
      itemId: l.inventoryItemId,
      inventoryNumber: l.inventoryNumber,
      title: l.title,
      books: books.map((b) => ({ ...b, thumbAssetId: thumbOf(b.itemId) })),
      thumbAssetId: thumbOf(books[0]?.itemId),
      startingPrice: money(l.startingPrice),
      hammerPrice: money(l.hammerPrice),
      sharePct: l.sharePct ? l.sharePct.toFixed(4).replace(/\.?0+$/, "") : null,
      rate: rateText(l.rate),
      rateSource: l.rateSource,
      commissionAmount: money(l.commissionAmount),
      netAmount: money(l.netAmount),
      buyerPremium: money(l.buyerPremium),
      collected: l.sold ? collectedOf(l.purchaseId) : false,
    };
  });
  const sold = lines.filter((l) => l.sold);
  const head = summary({ ...s, lines: s.lines.map((l) => ({ sold: l.sold, books: l.books })) });
  return {
    ...head,
    auctionHouseId: s.auctionHouseId,
    agreementVersion: s.agreementVersion,
    approvedBy: nameOf(s.approvedById),
    cancelReason: s.cancelReason,
    lines,
    warnings,
    buyerPremiumTotal: sold.some((l) => l.buyerPremium !== null) ? addMoney(...sold.map((l) => l.buyerPremium)) : null,
    collectedNet: addMoney(...sold.filter((l) => l.collected).map((l) => l.netAmount)),
    payments: s.payments.map((p) => ({ id: p.id, amount: p.amount.toFixed(2), currency: p.currency, paidAt: p.paidAt.toISOString().slice(0, 10), method: p.method, reference: p.reference, notes: p.notes, overReason: p.overReason, documentId: p.documentId, status: p.status, by: nameOf(p.recordedById), at: p.createdAt.toISOString(), voidedBy: nameOf(p.voidedById), voidedAt: p.voidedAt?.toISOString() ?? null, voidReason: p.voidReason })),
    adjustmentRows: s.adjustments.map((a) => ({ id: a.id, amount: a.amount.toFixed(2), reason: a.reason, by: nameOf(a.createdById), at: a.createdAt.toISOString() })),
  };
}
export type SettlementDetail = Awaited<ReturnType<typeof getSettlement>>;

/* ───────────────────────── approval, cancellation, adjustment ───────────────────────── */

export async function approveSettlement(user: UserPrincipal, id: string, version: number) {
  need(user, "settlement.approve");
  const s = await load(user, id);
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"settlement:" + s.catalogId}))`;
    const cur = await tx.settlement.findUniqueOrThrow({ where: { id }, include: { lines: true } });
    if (cur.status !== "DRAFT") throw new AppError("CONFLICT", "רק טיוטה ניתנת לאישור");
    if (cur.version !== version) throw new AppError("CONFLICT", "הטיוטה חושבה מחדש בינתיים. בדקו את הנתונים ואשרו שוב.");
    // what is approved is what was looked at, and it still matches the sale
    const fresh = (await calculate(user.organizationId, cur.catalogId, tx, cur.consignorId)).get(cur.consignorId) ?? [];
    if (signature(fresh) !== signature(cur.lines.map((l) => ({ ...l, hammerPrice: money(l.hammerPrice), rate: rateText(l.rate) })))) {
      throw new AppError("CONFLICT", "נתוני המכירה או העמלות השתנו מאז חישוב הטיוטה. לחצו ״חישוב מחדש״ לפני האישור.", { code: "DRAFT_STALE" });
    }
    if (cur.unresolved) throw new AppError("CONFLICT", `ל-${cur.unresolved} שורות אין עמלת מוכר מוגדרת. השלימו את העמלות וחשבו מחדש.`);
    await tx.settlement.update({ where: { id }, data: { status: "APPROVED", approvedAt: new Date(), approvedById: user.userId } });
    await financeEvents(tx, user, [{ action: "settlement.approved", consignorId: cur.consignorId, settlementId: id, after: { netTotal: cur.netTotal.toFixed(2), version } }]);
  });
  return { ok: true };
}

export async function cancelSettlement(user: UserPrincipal, id: string, reason: string) {
  need(user, "settlement.approve");
  const s = await load(user, id);
  const why = requireReason(reason, "ביטול ההתחשבנות");
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Settlement" WHERE id = ${id}::uuid FOR UPDATE`;
    const cur = await tx.settlement.findUniqueOrThrow({ where: { id } });
    if (cur.status === "CANCELLED") throw new AppError("CONFLICT", "ההתחשבנות כבר בוטלה");
    if (await tx.settlementPayment.count({ where: { settlementId: id, status: "RECORDED" } })) throw new AppError("CONFLICT", "נרשמו תשלומים להתחשבנות הזו. בטלו אותם קודם.");
    await tx.settlement.update({ where: { id }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: user.userId, cancelReason: why } });
    await tx.settlementLine.updateMany({ where: { settlementId: id }, data: { active: false } });
    await financeEvents(tx, user, [{ action: "settlement.cancelled", consignorId: s.consignorId, settlementId: id, before: { status: cur.status }, reason: why }]);
  });
  return { ok: true };
}

/** signed: "-25.00" lowers what the consignor is owed */
const signedMoney = (raw: unknown) => {
  const s = String(raw ?? "").trim();
  const neg = s.startsWith("-");
  const v = parseUsd(neg ? s.slice(1) : s);
  if (v === null) throw new Error("יש להזין סכום");
  return neg ? `-${v}` : v;
};

export const adjustmentSchema = z.object({ amount: z.union([z.string(), z.number()]), reason: z.string().max(500), opId: z.string().uuid() });

export async function addAdjustment(user: UserPrincipal, id: string, raw: z.input<typeof adjustmentSchema>) {
  need(user, "finance.correct");
  const input = adjustmentSchema.parse(raw);
  const s = await load(user, id);
  const reason = requireReason(input.reason, "התאמה כספית");
  let amount: string;
  try {
    amount = signedMoney(input.amount);
  } catch (e) {
    throw new AppError("VALIDATION", (e as Error).message);
  }
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Settlement" WHERE id = ${id}::uuid FOR UPDATE`;
    // the same request again (double click) adds nothing
    if (await tx.settlementAdjustment.findUnique({ where: { id: input.opId } })) return;
    const cur = await tx.settlement.findUniqueOrThrow({ where: { id } });
    if (cur.status !== "APPROVED") throw new AppError("CONFLICT", "התאמה נוספת להתחשבנות מאושרת. טיוטה מחשבים מחדש.");
    await tx.settlementAdjustment.create({ data: { id: input.opId, organizationId: user.organizationId, settlementId: id, amount: new Prisma.Decimal(amount), reason, createdById: user.userId } });
    await financeEvents(tx, user, [{ action: "settlement.adjusted", consignorId: s.consignorId, settlementId: id, after: { amount }, reason }]);
  });
  return { ok: true };
}

/* ───────────────────────── payments to the consignor ───────────────────────── */

export const settlementPaymentSchema = z.object({
  opId: z.string().uuid(),
  amount: z.union([z.string(), z.number()]),
  currency: z.string().length(3),
  paidAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  method: z.string().trim().max(60).nullish(),
  reference: z.string().trim().max(120).nullish(),
  notes: z.string().trim().max(1000).nullish(),
  overReason: z.string().trim().max(500).nullish(),
  documentId: z.string().uuid().nullish(),
  /** "yes, this is a second, separate payment" */
  confirmDuplicate: z.boolean().optional(),
});

export async function recordSettlementPayment(user: UserPrincipal, id: string, raw: z.input<typeof settlementPaymentSchema>) {
  need(user, "settlement.pay");
  const input = settlementPaymentSchema.parse(raw);
  const s = await load(user, id);
  let amount: string;
  try {
    amount = parseUsd(input.amount) ?? "";
    if (!amount) throw new Error("סכום התשלום נדרש");
  } catch (e) {
    throw new AppError("VALIDATION", (e as Error).message);
  }
  if (input.currency !== s.currency) throw new AppError("VALIDATION", `ההתחשבנות במטבע ${s.currency}. תשלום במטבע אחר דורש המרה מתועדת, ואינו נתמך.`);
  if (input.documentId && !(await db.consignorDocument.findFirst({ where: { id: input.documentId, organizationId: user.organizationId, consignorId: s.consignorId, kind: "PAYMENT" } }))) throw notFound("המסמך");
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Settlement" WHERE id = ${id}::uuid FOR UPDATE`;
    const prior = await tx.settlementPayment.findUnique({ where: { organizationId_opId: { organizationId: user.organizationId, opId: input.opId } } });
    if (prior) return { id: prior.id };
    const cur = await tx.settlement.findUniqueOrThrow({ where: { id }, include: headInclude });
    if (cur.status !== "APPROVED") throw new AppError("CONFLICT", "תשלום נרשם רק להתחשבנות מאושרת");
    const paidAt = new Date(input.paidAt);
    if (!input.confirmDuplicate && (await tx.settlementPayment.findFirst({ where: { settlementId: id, status: "RECORDED", amount: new Prisma.Decimal(amount), paidAt, reference: input.reference || null } }))) {
      throw new AppError("CONFIRMATION_REQUIRED", "כבר רשום תשלום זהה (סכום, תאריך ואסמכתה). לרשום תשלום נוסף?", { code: "DUPLICATE_PAYMENT" });
    }
    const { balance } = summary(cur);
    const over = cmpMoney(amount, balance) > 0;
    if (over && !input.overReason) throw new AppError("CONFIRMATION_REQUIRED", `הסכום גבוה מהיתרה לתשלום (${balance}). כדי לרשום אותו יש לציין סיבה.`, { code: "OVER_BALANCE", balance });
    const p = await tx.settlementPayment.create({
      data: { organizationId: user.organizationId, settlementId: id, opId: input.opId, amount: new Prisma.Decimal(amount), currency: s.currency, paidAt, method: input.method || null, reference: input.reference || null, notes: input.notes || null, overReason: over ? input.overReason : null, documentId: input.documentId ?? null, recordedById: user.userId },
    });
    await financeEvents(tx, user, [{ action: "payment.recorded", consignorId: s.consignorId, settlementId: id, after: { paymentId: p.id, amount, currency: s.currency, paidAt: input.paidAt, reference: input.reference || null }, reason: over ? input.overReason : null }]);
    return { id: p.id };
  });
}

export async function voidSettlementPayment(user: UserPrincipal, paymentId: string, reason: string) {
  need(user, "settlement.pay");
  const p = await db.settlementPayment.findFirst({ where: { id: paymentId, organizationId: user.organizationId } });
  if (!p) throw notFound("התשלום");
  const s = await load(user, p.settlementId);
  const why = requireReason(reason, "ביטול התשלום");
  await db.$transaction(async (tx) => {
    const r = await tx.settlementPayment.updateMany({ where: { id: paymentId, status: "RECORDED" }, data: { status: "VOIDED", voidedAt: new Date(), voidedById: user.userId, voidReason: why } });
    if (!r.count) throw new AppError("CONFLICT", "התשלום כבר בוטל");
    await financeEvents(tx, user, [{ action: "payment.voided", consignorId: s.consignorId, settlementId: s.id, before: { paymentId, amount: p.amount.toFixed(2) }, reason: why }]);
  });
  return { ok: true };
}
