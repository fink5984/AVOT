import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { ITEM_TYPES, PHOTO_STATUSES, COMMERCIAL_STATUSES } from "@avot/shared";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { canUser } from "../auth/permissions";
import { inventoryWhere, listInventory, type InventoryFilters, type InventoryRow } from "../services/inventory";
import { parseEnumList, parseIdList } from "@/lib/search-text";
import { parseRate, sameRate } from "@/lib/commission";
import { financeEvents, lockReasons, need, rateText, requireReason, type FinanceEventInput } from "./core";

/* ───────────────────────── a consignor's items, with their commission ───────────────────────── */

export const COMMISSION_KINDS = ["default", "custom", "missing"] as const;
export type CommissionKind = (typeof COMMISSION_KINDS)[number];

/** the filter of the items tab, as the page address holds it (also what "select all matching" sends) */
export const itemFilterSchema = z
  .object({ q: z.string().max(200), type: z.string(), photo: z.string(), comm: z.string(), catalogs: z.string(), addedFrom: z.string(), addedTo: z.string(), ckind: z.string(), crate: z.string() })
  .partial();
export type ItemFilter = z.infer<typeof itemFilterSchema>;

const day = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00`) : undefined);

function commissionWhere(kinds: CommissionKind[], rate: string | null): Prisma.InventoryItemWhereInput[] {
  const and: Prisma.InventoryItemWhereInput[] = [];
  if (kinds.length) {
    and.push({
      OR: kinds.map((k): Prisma.InventoryItemWhereInput => (k === "missing" ? { OR: [{ commission: null }, { commission: { rate: null } }] } : { commission: { source: k === "default" ? "DEFAULT" : "CUSTOM" } })),
    });
  }
  if (rate !== null) and.push({ commission: { rate: new Prisma.Decimal(rate) } });
  return and;
}

/** The inventory list's own options for this filter: the same search, the same rows, plus the commission conditions. */
function listOptions(user: UserPrincipal, consignorId: string, f: ItemFilter) {
  let rate: string | null = null;
  try {
    rate = parseRate(f.crate);
  } catch {
    rate = null;
  }
  const to = day(f.addedTo);
  const filters: InventoryFilters = {
    itemTypes: parseEnumList(f.type, ITEM_TYPES),
    photoStatuses: parseEnumList(f.photo, PHOTO_STATUSES),
    commercialStatuses: parseEnumList(f.comm, COMMERCIAL_STATUSES),
    addedFrom: day(f.addedFrom),
    addedTo: to ? new Date(to.getTime() + 24 * 3600 * 1000) : undefined,
  };
  // the commission conditions exist only for someone who may see commissions: a filter must not become a way to read them
  const extra = canUser(user, "commission.view") ? commissionWhere(parseEnumList(f.ckind, COMMISSION_KINDS), rate) : [];
  // here a book belongs to the catalog it is in now, and also to the one it was sold in (a sale ends the assignment)
  const catalogIds = parseIdList(f.catalogs);
  if (catalogIds.length) extra.push({ lotMemberships: { some: { removedAt: null, lot: { catalogId: { in: catalogIds }, OR: [{ assignmentStatus: "ACTIVE" }, { commercialStatus: "SOLD" }] } } } });
  return { q: f.q, consignorId, includeSold: true as const, filters, ...(extra.length ? { extraWhere: { AND: extra } } : {}) };
}

export interface ConsignorItemRow extends InventoryRow {
  itemType: string;
  categories: string[];
  /** undefined: the reader may not see commissions */
  commission?: { rate: string | null; source: "DEFAULT" | "CUSTOM" | null; locked: string | null };
  /** the combined lot the book sits in, if any */
  combinedLotId: string | null;
  /** the sale a sold book was sold in (it has no assignment any more) */
  soldIn: { lotId: string; lotNumber: number; catalogNumber: string; house: string } | null;
}

export async function listConsignorItems(user: UserPrincipal, consignorId: string, f: ItemFilter, page: number, pageSize = 60) {
  const data = await listInventory(user, { ...listOptions(user, consignorId, f), sort: "number", page, pageSize });
  const ids = data.items.map((i) => i.id);
  const see = canUser(user, "commission.view");
  const lotIds = data.items.flatMap((i) => (i.assignment && !("hidden" in i.assignment) ? [i.assignment.lotId] : []));
  const [facts, commissions, locks] = await Promise.all([
    db.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, itemType: true, categories: { select: { category: { select: { name: true } } } } } }),
    see ? db.itemCommission.findMany({ where: { inventoryItemId: { in: ids } } }) : [],
    see ? lockReasons(user.organizationId, ids) : new Map<string, string>(),
  ]);
  const sold = await db.lotMember.findMany({
    where: { inventoryItemId: { in: ids }, removedAt: null, lot: { commercialStatus: "SOLD", ...(user.houseIds ? { catalog: { auctionHouseId: { in: user.houseIds } } } : {}) } },
    select: { inventoryItemId: true, lot: { select: { id: true, lotNumber: true, catalog: { select: { number: true, auctionHouse: { select: { name: true } } } } } } },
  });
  const soldIn = new Map(sold.map((s) => [s.inventoryItemId, { lotId: s.lot.id, lotNumber: s.lot.lotNumber, catalogNumber: s.lot.catalog.number, house: s.lot.catalog.auctionHouse.name }]));
  // the lot it is in now, or was sold in: either can be a combined one
  const sizes = await db.lotMember.groupBy({ by: ["lotId"], where: { lotId: { in: [...lotIds, ...sold.map((s) => s.lot.id)] }, removedAt: null }, _count: { _all: true } });
  const combined = new Set(sizes.filter((s) => s._count._all > 1).map((s) => s.lotId));
  const items: ConsignorItemRow[] = data.items.map((i) => {
    const c = commissions.find((x) => x.inventoryItemId === i.id);
    const fact = facts.find((x) => x.id === i.id);
    return {
      ...i,
      itemType: fact?.itemType ?? "UNKNOWN",
      categories: fact?.categories.map((x) => x.category.name) ?? [],
      ...(see ? { commission: { rate: rateText(c?.rate), source: c?.source ?? null, locked: locks.get(i.id) ?? null } } : {}),
      soldIn: soldIn.get(i.id) ?? null,
      combinedLotId: [i.assignment && !("hidden" in i.assignment) ? i.assignment.lotId : null, soldIn.get(i.id)?.lotId].find((l): l is string => !!l && combined.has(l)) ?? null,
    };
  });
  return { total: data.total, page: data.page, pageSize: data.pageSize, items };
}

/* ───────────────────────── bulk change of item commissions ───────────────────────── */

export const bulkSchema = z.object({
  selection: z.union([
    z.object({ ids: z.array(z.string().uuid()).min(1).max(20000) }),
    z.object({ all: z.literal(true), filter: itemFilterSchema, exclude: z.array(z.string().uuid()).max(20000).default([]) }),
  ]),
  action: z.enum(["SET", "DEFAULT", "REMOVE"]),
  rate: z.union([z.string(), z.number()]).nullish(),
  /** change locked items too (needs finance.correct and a reason) */
  correction: z.object({ reason: z.string().max(500) }).nullish(),
});
export const bulkApplySchema = bulkSchema.extend({ opId: z.string().uuid(), token: z.string().length(64) });

export interface BulkPreview {
  token: string;
  selected: number;
  /** items that will change */
  affected: number;
  /** already exactly so */
  unchanged: number;
  rate: string | null;
  blocked: { id: string; inventoryNumber: string; title: string; reason: string }[];
}

interface Plan extends BulkPreview {
  changes: { id: string; before: { rate: string | null; source: string | null }; revision: number | null }[];
  after: { rate: string | null; source: "DEFAULT" | "CUSTOM" | null; agreementVersion: number | null };
}

async function selectedIds(user: UserPrincipal, consignorId: string, selection: z.infer<typeof bulkSchema>["selection"], tx: Tx) {
  if ("ids" in selection) {
    const rows = await tx.inventoryItem.findMany({ where: { id: { in: selection.ids }, organizationId: user.organizationId, consignorId, deletionRequestedAt: null }, select: { id: true } });
    if (rows.length !== new Set(selection.ids).size) throw new AppError("CONFLICT", "חלק מהפריטים אינם שייכים (עוד) למפקיד הזה. רעננו את הרשימה.");
    return rows.map((r) => r.id);
  }
  const rows = await tx.inventoryItem.findMany({ where: inventoryWhere(user.organizationId, listOptions(user, consignorId, selection.filter)), select: { id: true } });
  const not = new Set(selection.exclude);
  return rows.map((r) => r.id).filter((id) => !not.has(id));
}

async function plan(user: UserPrincipal, consignorId: string, input: z.infer<typeof bulkSchema>, tx: Tx, lock: boolean): Promise<Plan> {
  const consignor = await tx.consignor.findFirst({ where: { id: consignorId, organizationId: user.organizationId }, select: { id: true } });
  if (!consignor) throw notFound("המפקיד");
  let after: Plan["after"];
  if (input.action === "SET") {
    let rate: string | null;
    try {
      rate = parseRate(input.rate);
    } catch (e) {
      throw new AppError("VALIDATION", (e as Error).message);
    }
    if (rate === null) throw new AppError("VALIDATION", "יש להזין אחוז עמלת מוכר");
    after = { rate, source: "CUSTOM", agreementVersion: null };
  } else if (input.action === "DEFAULT") {
    const a = await tx.consignorAgreement.findUnique({ where: { consignorId } });
    if (!a?.defaultRate) throw new AppError("CONFLICT", "למפקיד אין עמלת ברירת מחדל. אפשר להסיר את העמלה מהפריטים, והם יסומנו כחסרי עמלה.", { code: "NO_DEFAULT" });
    after = { rate: rateText(a.defaultRate), source: "DEFAULT", agreementVersion: a.version };
  } else after = { rate: null, source: null, agreementVersion: null };

  if (input.correction) {
    need(user, "finance.correct");
    requireReason(input.correction.reason, "תיקון נתונים נעולים");
  }
  const ids = (await selectedIds(user, consignorId, input.selection, tx)).sort();
  if (lock && ids.length) await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  const [current, locks, names] = await Promise.all([
    tx.itemCommission.findMany({ where: { inventoryItemId: { in: ids } } }),
    lockReasons(user.organizationId, ids, tx),
    tx.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, inventoryNumber: true, title: true } }),
  ]);
  const byId = new Map(current.map((c) => [c.inventoryItemId, c]));
  const nameOf = new Map(names.map((n) => [n.id, n]));
  const changes: Plan["changes"] = [];
  const blocked: Plan["blocked"] = [];
  let unchanged = 0;
  for (const id of ids) {
    const c = byId.get(id);
    const before = { rate: rateText(c?.rate), source: c?.source ?? null };
    if (sameRate(before.rate, after.rate) && before.source === after.source) {
      unchanged += 1;
      continue;
    }
    const why = locks.get(id);
    if (why && !input.correction) {
      const n = nameOf.get(id)!;
      blocked.push({ id, inventoryNumber: n.inventoryNumber, title: n.title, reason: why });
      continue;
    }
    changes.push({ id, before, revision: c?.revision ?? null });
  }
  // what the person confirmed: exactly these books, as they were, to exactly this value
  const token = createHash("sha256")
    .update(JSON.stringify([after.rate, after.source, changes.map((c) => [c.id, c.revision]), blocked.map((b) => b.id)]))
    .digest("hex");
  return { token, selected: ids.length, affected: changes.length, unchanged, rate: after.rate, blocked, changes, after };
}

export async function previewBulkCommission(user: UserPrincipal, consignorId: string, raw: z.input<typeof bulkSchema>): Promise<BulkPreview> {
  need(user, "commission.edit");
  const { changes: _c, after: _a, ...preview } = await plan(user, consignorId, bulkSchema.parse(raw), db, false);
  return preview;
}

export interface BulkResult {
  batchId: string;
  changed: number;
  unchanged: number;
  blocked: number;
}

export async function applyBulkCommission(user: UserPrincipal, consignorId: string, raw: z.input<typeof bulkApplySchema>): Promise<BulkResult> {
  need(user, "commission.edit");
  const input = bulkApplySchema.parse(raw);
  const prior = await db.commissionBatch.findUnique({ where: { organizationId_opId: { organizationId: user.organizationId, opId: input.opId } } });
  if (prior) return prior.result as unknown as BulkResult;
  try {
    return await db.$transaction(
      async (tx) => {
        const p = await plan(user, consignorId, input, tx, true);
        if (p.token !== input.token) throw new AppError("CONFLICT", "הפריטים השתנו מאז שהוצגו לאישור (משתמש אחר, מכירה או נעילה). בדקו את הרשימה ואשרו שוב.", { code: "STALE_SELECTION" });
        if (!p.changes.length) throw new AppError("CONFLICT", "אין פריטים שניתן לעדכן");
        const batch = await tx.commissionBatch.create({ data: { organizationId: user.organizationId, consignorId, opId: input.opId, createdById: user.userId, result: {} } });
        const data = {
          rate: p.after.rate === null ? null : new Prisma.Decimal(p.after.rate),
          source: p.after.source,
          agreementVersion: p.after.agreementVersion,
          setById: user.userId,
          setAt: new Date(),
        };
        const existing = p.changes.filter((c) => c.revision !== null).map((c) => c.id);
        const fresh = p.changes.filter((c) => c.revision === null).map((c) => c.id);
        if (existing.length) await tx.itemCommission.updateMany({ where: { inventoryItemId: { in: existing } }, data: { ...data, revision: { increment: 1 } } });
        if (fresh.length) await tx.itemCommission.createMany({ data: fresh.map((id) => ({ inventoryItemId: id, organizationId: user.organizationId, ...data })) });
        const action = input.action === "SET" ? "commission.set" : input.action === "DEFAULT" ? "commission.reset_default" : "commission.removed";
        await financeEvents(
          tx,
          user,
          p.changes.map((c): FinanceEventInput => ({ action, consignorId, inventoryItemId: c.id, batchId: batch.id, before: c.before, after: { rate: p.after.rate, source: p.after.source }, reason: input.correction?.reason.trim() ?? null })),
        );
        const result: BulkResult = { batchId: batch.id, changed: p.changes.length, unchanged: p.unchanged, blocked: p.blocked.length };
        await tx.commissionBatch.update({ where: { id: batch.id }, data: { result: asJson(result) } });
        return result;
      },
      { timeout: 120_000 },
    );
  } catch (err) {
    // the same click twice, at the same moment: the other one's result is the answer
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const raced = await db.commissionBatch.findUnique({ where: { organizationId_opId: { organizationId: user.organizationId, opId: input.opId } } });
      if (raced) return raced.result as unknown as BulkResult;
    }
    throw err;
  }
}

/* ───────────────────────── the consignor's default ───────────────────────── */

export const APPLY_MODES = ["NEW_ONLY", "EXISTING", "MISSING"] as const;
export type ApplyMode = (typeof APPLY_MODES)[number];

export const agreementSchema = z.object({
  rate: z.union([z.string(), z.number(), z.null()]),
  apply: z.enum(APPLY_MODES).default("NEW_ONLY"),
  /** the version the person was looking at: a change made meanwhile is not overwritten */
  expectedVersion: z.number().int().min(0),
});

export async function getAgreement(user: UserPrincipal, consignorId: string) {
  need(user, "commission.view");
  const c = await db.consignor.findFirst({ where: { id: consignorId, organizationId: user.organizationId }, select: { id: true } });
  if (!c) throw notFound("המפקיד");
  const a = await db.consignorAgreement.findUnique({ where: { consignorId } });
  return { rate: rateText(a?.defaultRate), version: a?.version ?? 0 };
}

/** which existing books each choice would change (sold and locked books are never among them) */
async function agreementTargets(user: UserPrincipal, consignorId: string, rate: string | null, tx: Tx) {
  const items = await tx.inventoryItem.findMany({
    where: { organizationId: user.organizationId, consignorId, deletionRequestedAt: null },
    select: { id: true, commission: { select: { rate: true, source: true } } },
    orderBy: { id: "asc" },
  });
  const locks = await lockReasons(user.organizationId, items.map((i) => i.id), tx);
  const open = items.filter((i) => !locks.has(i.id));
  const missing = open.filter((i) => !i.commission?.rate);
  const followers = open.filter((i) => i.commission?.source === "DEFAULT" && rate !== null && !sameRate(rateText(i.commission.rate), rate));
  return {
    NEW_ONLY: [] as typeof items,
    EXISTING: rate === null ? [] : [...missing, ...followers],
    MISSING: rate === null ? [] : missing,
    locked: items.length - open.length,
    custom: open.filter((i) => i.commission?.source === "CUSTOM").length,
  };
}

const rateOrThrow = (raw: unknown) => {
  try {
    return parseRate(raw);
  } catch (e) {
    throw new AppError("VALIDATION", (e as Error).message);
  }
};

export async function previewAgreement(user: UserPrincipal, consignorId: string, raw: unknown) {
  need(user, "commission.edit");
  await getAgreement(user, consignorId);
  const t = await agreementTargets(user, consignorId, rateOrThrow(raw), db);
  return { counts: { NEW_ONLY: 0, EXISTING: t.EXISTING.length, MISSING: t.MISSING.length }, locked: t.locked, custom: t.custom };
}

export async function setAgreement(user: UserPrincipal, consignorId: string, raw: z.input<typeof agreementSchema>) {
  need(user, "commission.edit");
  const input = agreementSchema.parse(raw);
  const rate = rateOrThrow(input.rate);
  await getAgreement(user, consignorId);
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Consignor" WHERE id = ${consignorId}::uuid FOR UPDATE`;
      const now = await tx.consignorAgreement.findUnique({ where: { consignorId } });
      if ((now?.version ?? 0) !== input.expectedVersion) throw new AppError("CONFLICT", "עמלת ברירת המחדל שונתה בינתיים. רעננו ונסו שוב.");
      const version = input.expectedVersion + 1;
      const value = rate === null ? null : new Prisma.Decimal(rate);
      await tx.consignorAgreement.upsert({
        where: { consignorId },
        create: { consignorId, organizationId: user.organizationId, defaultRate: value, version, updatedById: user.userId },
        update: { defaultRate: value, version, updatedById: user.userId },
      });
      const targets = (await agreementTargets(user, consignorId, rate, tx))[input.apply];
      const ids = targets.map((t) => t.id);
      if (ids.length) {
        await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
        const data = { rate: value, source: "DEFAULT" as const, agreementVersion: version, setById: user.userId, setAt: new Date() };
        await tx.itemCommission.updateMany({ where: { inventoryItemId: { in: ids } }, data: { ...data, revision: { increment: 1 } } });
        await tx.itemCommission.createMany({ data: ids.map((id) => ({ inventoryItemId: id, organizationId: user.organizationId, ...data })), skipDuplicates: true });
      }
      await financeEvents(tx, user, [
        { action: "agreement.default_changed", consignorId, before: { rate: rateText(now?.defaultRate), version: now?.version ?? 0 }, after: { rate, version, apply: input.apply, items: ids.length } },
        ...targets.map((t): FinanceEventInput => ({ action: "commission.default_applied", consignorId, inventoryItemId: t.id, before: { rate: rateText(t.commission?.rate), source: t.commission?.source ?? null }, after: { rate, source: "DEFAULT" } })),
      ]);
      return { rate, version, applied: ids.length };
    },
    { timeout: 120_000 },
  );
}

/* ───────────────────────── history ───────────────────────── */

export async function financeHistory(user: UserPrincipal, o: { consignorId?: string; inventoryItemId?: string; settlementId?: string; page?: number }) {
  if (o.settlementId) need(user, "settlement.view");
  else need(user, "commission.view");
  const where: Prisma.FinanceEventWhereInput = {
    organizationId: user.organizationId,
    ...(o.consignorId ? { consignorId: o.consignorId } : {}),
    ...(o.inventoryItemId ? { inventoryItemId: o.inventoryItemId } : {}),
    ...(o.settlementId ? { settlementId: o.settlementId } : {}),
    // settlement and payment entries need the settlement permission
    ...(canUser(user, "settlement.view") ? {} : { settlementId: null }),
  };
  // a person limited to one auction house does not read the other house's settlements in the history
  if (user.houseIds) {
    const hidden = await db.settlement.findMany({ where: { organizationId: user.organizationId, auctionHouseId: { notIn: user.houseIds } }, select: { id: true } });
    if (hidden.length) where.AND = [{ OR: [{ settlementId: null }, { settlementId: { notIn: hidden.map((h) => h.id) } }] }];
  }
  const page = Math.max(1, o.page ?? 1);
  const [total, rows] = await Promise.all([db.financeEvent.count({ where }), db.financeEvent.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * 50, take: 50 })]);
  const [users, items] = await Promise.all([
    db.user.findMany({ where: { id: { in: rows.flatMap((r) => (r.userId ? [r.userId] : [])) } }, select: { id: true, name: true } }),
    db.inventoryItem.findMany({ where: { id: { in: rows.flatMap((r) => (r.inventoryItemId ? [r.inventoryItemId] : [])) } }, select: { id: true, inventoryNumber: true } }),
  ]);
  return {
    total,
    page,
    events: rows.map((r) => ({
      id: r.id,
      action: r.action,
      at: r.createdAt.toISOString(),
      user: users.find((u) => u.id === r.userId)?.name ?? null,
      item: items.find((i) => i.id === r.inventoryItemId)?.inventoryNumber ?? null,
      before: r.before as Record<string, unknown> | null,
      after: r.after as Record<string, unknown> | null,
      reason: r.reason,
      batchId: r.batchId,
    })),
  };
}
