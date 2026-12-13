import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import type { UserPrincipal } from "../auth/principal";
import { canUser } from "../auth/permissions";
import { addMoney } from "@/lib/money";
import { rateText } from "./core";
import { listSettlements } from "./settlements";

/* The figures of the consignors page. Counted in the database, not per consignor, so hundreds of them stay quick. */

export interface ConsignorFigures {
  items: number;
  inStock: number;
  sold: number;
  /** undefined without the permission */
  defaultRate?: string | null;
  custom?: number;
  missing?: number;
  /** per currency, approved settlements only */
  balances?: { currency: string; amount: string }[];
}

export async function consignorFigures(user: UserPrincipal, ids: string[]): Promise<Map<string, ConsignorFigures>> {
  const out = new Map<string, ConsignorFigures>(ids.map((id) => [id, { items: 0, inStock: 0, sold: 0 }]));
  if (!ids.length) return out;
  const rows = await db.$queryRaw<{ consignorId: string; items: number; inStock: number; sold: number; custom: number; missing: number }[]>`
    SELECT i."consignorId" AS "consignorId",
      count(*)::int AS "items",
      count(*) FILTER (WHERE i."commercialStatus" <> 'SOLD' AND i."physicalStatus" <> 'SHIPPED')::int AS "inStock",
      count(*) FILTER (WHERE i."commercialStatus" = 'SOLD')::int AS "sold",
      count(*) FILTER (WHERE c."source" = 'CUSTOM')::int AS "custom",
      count(*) FILTER (WHERE c."rate" IS NULL)::int AS "missing"
    FROM "InventoryItem" i LEFT JOIN "ItemCommission" c ON c."inventoryItemId" = i.id
    WHERE i."organizationId" = ${user.organizationId}::uuid AND i."deletionRequestedAt" IS NULL AND i."consignorId" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
    GROUP BY i."consignorId"`;
  const see = canUser(user, "commission.view");
  for (const r of rows) Object.assign(out.get(r.consignorId)!, { items: r.items, inStock: r.inStock, sold: r.sold, ...(see ? { custom: r.custom, missing: r.missing } : {}) });
  if (see) {
    const agreements = new Map((await db.consignorAgreement.findMany({ where: { consignorId: { in: ids } } })).map((a) => [a.consignorId, rateText(a.defaultRate)]));
    for (const [id, f] of out) Object.assign(f, { defaultRate: agreements.get(id) ?? null, custom: f.custom ?? 0, missing: f.missing ?? 0 });
  }
  if (canUser(user, "settlement.view")) {
    const { settlements } = await listSettlements(user, { status: "APPROVED" });
    for (const f of out.values()) f.balances = [];
    for (const s of settlements) {
      const f = out.get(s.consignorId);
      if (!f) continue;
      const b = f.balances!.find((x) => x.currency === s.currency);
      if (b) b.amount = addMoney(b.amount, s.balance);
      else f.balances!.push({ currency: s.currency, amount: s.balance });
    }
    for (const f of out.values()) f.balances = f.balances!.filter((b) => b.amount !== "0.00");
  }
  return out;
}
