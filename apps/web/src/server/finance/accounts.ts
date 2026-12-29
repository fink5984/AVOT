import "server-only";
import { db } from "../db";
import type { UserPrincipal } from "../auth/principal";
import { catalogScope } from "../auth/houses";
import { addMoney, cmpMoney, subMoney } from "@/lib/money";
import { searchTokens } from "@/lib/search-text";
import { need } from "./core";
import { calculateAll } from "./settlements";

/*
 * The house's accounts: what the sales brought in and what is owed out, per catalog.
 *   income   = the buyers' commission (what is charged on top of the hammer) + the consignors' commission (the part of the hammer
 *              the house keeps) + the whole hammer of books the house owns (no consignor);
 *   owed out = what the consignors are to receive (hammer less commission), and what of it was already paid out;
 *   buyers   = charged, collected, still to collect. Tax is collected for the state: shown apart, never income.
 * The consignors' side is calculated from the sold lots and their rates, so it is there before any settlement is made;
 * what is already paid out comes from the settlements' recorded payments. A sold lot without a known rate is counted apart
 * ("unresolved") and adds nothing to the commission.
 */

export interface AccountsFilter {
  /** catalog name or number */
  q?: string;
  catalogIds?: string[];
  houseIds?: string[];
  /** yyyy-mm-dd, on the sale date */
  from?: string;
  to?: string;
}

export interface CatalogAccount {
  catalogId: string;
  number: string;
  name: string;
  house: string;
  saleDate: string | null;
  lots: number;
  hammer: string;
  buyerCommission: string;
  tax: string;
  buyerCharge: string;
  /** of what was collected, the delivery money buyers paid on their bills (not income: it pays the carrier) */
  shippingCollected: string;
  buyerCollected: string;
  buyerOutstanding: string;
  consignorCommission: string;
  ownStock: string;
  income: string;
  consignorOwed: string;
  consignorPaid: string;
  consignorOutstanding: string;
  /** sold lots whose rate is not known: their commission is not in the figures */
  unresolved: number;
}

const zero = "0.00";
const sum = (xs: (string | null | undefined)[]) => addMoney(...xs.map((x) => x ?? zero));
const dec = (d: { toFixed(n: number): string } | null | undefined) => (d ? d.toFixed(2) : zero);

export async function accountsOverview(user: UserPrincipal, f: AccountsFilter = {}) {
  need(user, "settlement.view");
  const houseIds = f.houseIds?.length ? f.houseIds : undefined;
  const catalogs = await db.catalog.findMany({
    where: {
      organizationId: user.organizationId,
      ...catalogScope(user),
      ...(houseIds ? { auctionHouseId: { in: user.houseIds ? houseIds.filter((h) => user.houseIds!.includes(h)) : houseIds } } : {}),
      ...(f.catalogIds?.length ? { id: { in: f.catalogIds } } : {}),
      ...(searchTokens(f.q).length ? { AND: searchTokens(f.q).map((w) => ({ OR: [{ name: { contains: w, mode: "insensitive" as const } }, { number: { contains: w, mode: "insensitive" as const } }] })) } : {}),
      ...(f.from || f.to ? { saleDate: { ...(f.from ? { gte: new Date(f.from) } : {}), ...(f.to ? { lte: new Date(f.to) } : {}) } } : {}),
    },
    select: { id: true, number: true, name: true, saleDate: true, auctionHouse: { select: { name: true } } },
    orderBy: [{ saleDate: "desc" }, { createdAt: "desc" }],
    take: 300,
  });
  const ids = catalogs.map((c) => c.id);
  if (!ids.length) return { rows: [] as CatalogAccount[], totals: totalsOf([]) };

  const [purchases, payments, settlements] = await Promise.all([
    db.purchase.groupBy({ by: ["catalogId"], where: { organizationId: user.organizationId, catalogId: { in: ids }, status: "ACTIVE", lotId: { not: null } }, _sum: { hammerPrice: true, buyerPremium: true, tax: true }, _count: true }),
    db.payment.findMany({ where: { organizationId: user.organizationId, status: "RECORDED", order: { catalogId: { in: ids } } }, select: { amount: true, shippingPart: true, order: { select: { catalogId: true } } } }),
    db.settlement.findMany({ where: { organizationId: user.organizationId, catalogId: { in: ids }, status: "APPROVED" }, select: { catalogId: true, payments: { select: { amount: true, status: true } } } }),
  ]);

  const rows: CatalogAccount[] = [];
  for (const c of catalogs) {
    const p = purchases.find((x) => x.catalogId === c.id);
    if (!p || p._count === 0) continue;
    const lines = await db.$transaction((tx) => calculateAll(user.organizationId, c.id, tx));
    const sold = [...lines.values()].flat().filter((l) => l.sold);
    const hammer = dec(p._sum.hammerPrice);
    const buyerCommission = dec(p._sum.buyerPremium);
    const tax = dec(p._sum.tax);
    const shippingCollected = sum(payments.filter((x) => x.order.catalogId === c.id).map((x) => x.shippingPart?.toFixed(2)));
    const buyerCharge = sum([hammer, buyerCommission, tax, shippingCollected]);
    const buyerCollected = sum(payments.filter((x) => x.order.catalogId === c.id).map((x) => x.amount.toFixed(2)));
    const consignorHammer = sum(sold.map((l) => l.hammerPrice));
    const consignorCommission = sum(sold.map((l) => l.commissionAmount));
    const consignorOwed = sum(sold.map((l) => l.netAmount));
    // books the house owns: no consignor, so the whole hammer is the house's
    const ownStock = cmpMoney(hammer, consignorHammer) > 0 ? subMoney(hammer, consignorHammer) : zero;
    const consignorPaid = sum(settlements.filter((s) => s.catalogId === c.id).flatMap((s) => s.payments.filter((x) => x.status === "RECORDED").map((x) => x.amount.toFixed(2))));
    rows.push({
      catalogId: c.id,
      number: c.number,
      name: c.name,
      house: c.auctionHouse.name,
      saleDate: c.saleDate?.toISOString().slice(0, 10) ?? null,
      lots: p._count,
      hammer,
      buyerCommission,
      tax,
      buyerCharge,
      shippingCollected,
      buyerCollected,
      buyerOutstanding: cmpMoney(buyerCharge, buyerCollected) > 0 ? subMoney(buyerCharge, buyerCollected) : zero,
      consignorCommission,
      ownStock,
      income: sum([buyerCommission, consignorCommission, ownStock]),
      consignorOwed,
      consignorPaid,
      consignorOutstanding: cmpMoney(consignorOwed, consignorPaid) > 0 ? subMoney(consignorOwed, consignorPaid) : zero,
      unresolved: sold.filter((l) => l.commissionAmount === null).length,
    });
  }
  return { rows, totals: totalsOf(rows) };
}

function totalsOf(rows: CatalogAccount[]) {
  const t = (k: keyof CatalogAccount) => sum(rows.map((r) => r[k] as string));
  return {
    catalogs: rows.length,
    lots: rows.reduce((n, r) => n + r.lots, 0),
    hammer: t("hammer"),
    buyerCommission: t("buyerCommission"),
    tax: t("tax"),
    buyerCharge: t("buyerCharge"),
    shippingCollected: t("shippingCollected"),
    buyerCollected: t("buyerCollected"),
    buyerOutstanding: t("buyerOutstanding"),
    consignorCommission: t("consignorCommission"),
    ownStock: t("ownStock"),
    income: t("income"),
    consignorOwed: t("consignorOwed"),
    consignorPaid: t("consignorPaid"),
    consignorOutstanding: t("consignorOutstanding"),
    unresolved: rows.reduce((n, r) => n + r.unresolved, 0),
  };
}

/**
 * What each consignor has earned from sold lots that no approved settlement has counted yet (hammer less commission), in
 * dollars. It is shown beside the balance, which only counts approved settlements - so a sale that is still open, or not yet
 * settled, is not invisible on the consignor's page.
 */
export async function consignorAccrued(user: UserPrincipal, consignorIds: string[]): Promise<Map<string, { net: string; commission: string; lots: number }>> {
  const out = new Map<string, { net: string; commission: string; lots: number }>();
  if (!consignorIds.length) return out;
  need(user, "settlement.view");
  const catalogs = await db.purchase.findMany({ where: { organizationId: user.organizationId, status: "ACTIVE", lotId: { not: null }, catalogId: { not: null }, ...(user.houseIds ? { catalog: { auctionHouseId: { in: user.houseIds } } } : {}) }, select: { catalogId: true }, distinct: ["catalogId"] });
  for (const { catalogId } of catalogs) {
    const lines = await db.$transaction((tx) => calculateAll(user.organizationId, catalogId!, tx, { onlyOpen: true }));
    for (const [consignorId, ls] of lines) {
      if (!consignorIds.includes(consignorId)) continue;
      const sold = ls.filter((l) => l.sold);
      if (!sold.length) continue;
      const cur = out.get(consignorId) ?? { net: zero, commission: zero, lots: 0 };
      out.set(consignorId, { net: addMoney(cur.net, sum(sold.map((l) => l.netAmount))), commission: addMoney(cur.commission, sum(sold.map((l) => l.commissionAmount))), lots: cur.lots + sold.length });
    }
  }
  return out;
}
