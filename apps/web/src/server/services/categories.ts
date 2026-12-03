import "server-only";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import type { UserPrincipal } from "../auth/principal";

/*
 * The categories of items: content categories (exactly one primary, any number of secondary) and special attributes,
 * kept apart. They do not replace the item type (a book stays a BOOK; "חסידות" is its category). The AI chooses only
 * from the active lists; a person's choice is never overwritten afterwards.
 */

export const CATEGORY_KINDS = ["CONTENT", "ATTRIBUTE"] as const;
export type CategoryKind = (typeof CATEGORY_KINDS)[number];

export const DEFAULT_CATEGORIES: Record<CategoryKind, [string, string][]> = {
  CONTENT: [
    ["chassidut", "חסידות"],
    ["kabbalah", "קבלה"],
    ["mussar", "מוסר"],
    ["halacha", "הלכה"],
    ["responsa", 'שו"ת'],
    ["talmud", "תלמוד"],
    ["chumash", "חומשים ומפרשים"],
    ["tanach", 'תנ"ך'],
    ["tefillah", "תפילה ומחזורים"],
    ["haggadah", "הגדה של פסח"],
    ["drush", "דרוש"],
    ["yesod", "ספרי יסוד"],
    ["history", "היסטוריה ותולדות"],
    ["manuscripts", "כתבי יד"],
    ["letters", "מכתבים ומסמכים"],
    ["other", "אחר"],
  ],
  ATTRIBUTE: [
    ["first_edition", "מהדורה ראשונה"],
    ["rare_print", "דפוס נדיר"],
    ["signature", "חתימה"],
    ["dedication", "הקדשה"],
    ["glosses", "הגהות"],
    ["owner_stamp", "חותמת בעלות"],
    ["provenance", "עותק מיוחס"],
    ["binding", "כריכה מיוחדת"],
    ["eretz_israel", "דפוסי ארץ ישראל"],
    ["set", "סט ספרים"],
  ],
};

/** Every organization starts with the built-in lists (once; an admin's renames and removals are kept). */
export async function ensureCategories(organizationId: string, tx: Tx = db) {
  const existing = await tx.category.count({ where: { organizationId } });
  if (existing) return;
  await tx.category.createMany({
    data: CATEGORY_KINDS.flatMap((kind) => DEFAULT_CATEGORIES[kind].map(([code, name], i) => ({ organizationId, kind, code, name, sortOrder: i }))),
    skipDuplicates: true,
  });
}

export async function listCategories(organizationId: string, opts: { activeOnly?: boolean } = {}) {
  await ensureCategories(organizationId);
  const rows = await db.category.findMany({ where: { organizationId, ...(opts.activeOnly ? { active: true } : {}) }, orderBy: [{ kind: "asc" }, { sortOrder: "asc" }, { name: "asc" }], include: { _count: { select: { items: true } } } });
  return rows.map((c) => ({ id: c.id, kind: c.kind as CategoryKind, code: c.code, name: c.name, sortOrder: c.sortOrder, active: c.active, itemCount: c._count.items }));
}

export const categoryInputSchema = z.object({ kind: z.enum(CATEGORY_KINDS), name: z.string().trim().min(1).max(60) });
export const categoryPatchSchema = z.object({ name: z.string().trim().min(1).max(60).optional(), active: z.boolean().optional(), sortOrder: z.number().int().min(0).max(10_000).optional() });

const duplicate = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

export async function createCategory(user: UserPrincipal, input: z.infer<typeof categoryInputSchema>) {
  await ensureCategories(user.organizationId);
  const last = await db.category.aggregate({ where: { organizationId: user.organizationId, kind: input.kind }, _max: { sortOrder: true } });
  try {
    const c = await db.category.create({ data: { organizationId: user.organizationId, kind: input.kind, name: input.name, sortOrder: (last._max.sortOrder ?? 0) + 1 } });
    await audit(user, { action: "category.created", entityType: "settings", entityId: c.id, data: { kind: input.kind, name: input.name } });
    return c;
  } catch (err) {
    if (duplicate(err)) throw new AppError("CONFLICT", "קטגוריה בשם זה כבר קיימת");
    throw err;
  }
}

/** Rename / reorder / deactivate. Categories are never deleted: books keep what they were given. */
export async function updateCategory(user: UserPrincipal, id: string, input: z.infer<typeof categoryPatchSchema>) {
  const c = await db.category.findFirst({ where: { id, organizationId: user.organizationId } });
  if (!c) throw notFound("הקטגוריה");
  try {
    const u = await db.category.update({ where: { id }, data: input });
    await audit(user, { action: "category.updated", entityType: "settings", entityId: id, data: { before: { name: c.name, active: c.active }, after: input } });
    return u;
  } catch (err) {
    if (duplicate(err)) throw new AppError("CONFLICT", "קטגוריה בשם זה כבר קיימת");
    throw err;
  }
}

export async function itemCategories(itemId: string, tx: Tx = db) {
  const rows = await tx.itemCategory.findMany({ where: { inventoryItemId: itemId }, include: { category: { select: { id: true, name: true, kind: true } } }, orderBy: { createdAt: "asc" } });
  const view = (r: (typeof rows)[number]) => ({ id: r.category.id, name: r.category.name, source: r.source, confidence: r.confidence });
  return {
    primary: rows.filter((r) => r.isPrimary).map(view)[0] ?? null,
    secondary: rows.filter((r) => !r.isPrimary && r.category.kind === "CONTENT").map(view),
    attributes: rows.filter((r) => r.category.kind === "ATTRIBUTE").map(view),
  };
}

export interface CategoryNames {
  primary: string | null;
  secondary: string[];
  attributes: string[];
}

/**
 * Writes the categories of a book. `source` "AI" / "AUTO" never replaces a person's choice (categoriesTouchedAt).
 * Returns false when nothing was written for that reason.
 */
export async function writeItemCategories(
  tx: Tx,
  organizationId: string,
  itemId: string,
  value: { primaryId: string | null; secondaryIds: string[]; attributeIds: string[] },
  meta: { source: "AI" | "AUTO" | "MANUAL"; runId?: string | null; confidence?: string | null },
): Promise<boolean> {
  if (meta.source !== "MANUAL") {
    const state = await tx.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { categoriesTouchedAt: true } });
    if (state?.categoriesTouchedAt) return false;
    if (await tx.itemCategory.count({ where: { inventoryItemId: itemId, source: "MANUAL" } })) return false;
  }
  const ids = [...new Set([value.primaryId, ...value.secondaryIds, ...value.attributeIds].filter((x): x is string => !!x))];
  const known = await tx.category.findMany({ where: { id: { in: ids }, organizationId }, select: { id: true, kind: true } });
  const kindOf = new Map(known.map((k) => [k.id, k.kind]));
  if (value.primaryId && kindOf.get(value.primaryId) !== "CONTENT") throw new AppError("VALIDATION", "הקטגוריה הראשית חייבת להיות קטגוריית תוכן");
  await tx.itemCategory.deleteMany({ where: { inventoryItemId: itemId } });
  await tx.itemCategory.createMany({
    data: ids
      .filter((id) => kindOf.has(id))
      .map((id) => ({ inventoryItemId: itemId, organizationId, categoryId: id, isPrimary: id === value.primaryId, source: meta.source, runId: meta.runId ?? null, confidence: meta.confidence ?? null })),
  });
  return true;
}

export async function categoryIdsByName(organizationId: string, names: CategoryNames, tx: Tx = db) {
  const rows = await tx.category.findMany({ where: { organizationId, active: true }, select: { id: true, name: true, kind: true } });
  const find = (kind: CategoryKind, name: string) => rows.find((r) => r.kind === kind && r.name === name)?.id ?? null;
  return {
    primaryId: names.primary ? find("CONTENT", names.primary) : null,
    secondaryIds: names.secondary.map((n) => find("CONTENT", n)).filter((x): x is string => !!x),
    attributeIds: names.attributes.map((n) => find("ATTRIBUTE", n)).filter((x): x is string => !!x),
  };
}

export const itemCategoriesSchema = z.object({ primaryId: z.string().uuid().nullable(), secondaryIds: z.array(z.string().uuid()).max(8), attributeIds: z.array(z.string().uuid()).max(12) });

export async function setItemCategories(user: UserPrincipal, itemId: string, input: z.infer<typeof itemCategoriesSchema>) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, select: { id: true } });
  if (!item) throw notFound("הספר");
  return db.$transaction(async (tx) => {
    const before = await itemCategories(itemId, tx);
    await writeItemCategories(tx, user.organizationId, itemId, input, { source: "MANUAL" });
    await tx.itemAiState.upsert({ where: { inventoryItemId: itemId }, create: { inventoryItemId: itemId, organizationId: user.organizationId, categoriesTouchedAt: new Date() }, update: { categoriesTouchedAt: new Date() } });
    const after = await itemCategories(itemId, tx);
    await audit(user, { action: "category.item_changed", entityType: "inventory", entityId: itemId, inventoryItemId: itemId, data: { before: before.primary?.name ?? null, after: after.primary?.name ?? null } }, tx);
    return after;
  });
}

/**
 * Per PRIMARY category (each book counted once): books, offered in catalogs, sold, sell-through, hammer totals.
 * A book sold twice counts its sales' value, but is one sold book.
 */
export async function categoryReport(organizationId: string) {
  const rows = await db.$queryRaw<{ name: string | null; items: number; offered: number; sold: number; sales: number; total: number | null; average: number | null }[]>`
    WITH primary_cat AS (
      SELECT i.id AS item_id, c.name AS name
      FROM "InventoryItem" i
      LEFT JOIN "ItemCategory" ic ON ic."inventoryItemId" = i.id AND ic."isPrimary"
      LEFT JOIN "Category" c ON c.id = ic."categoryId"
      WHERE i."organizationId" = ${organizationId}::uuid AND i."deletionRequestedAt" IS NULL
    ),
    offered AS (
      SELECT DISTINCT m."inventoryItemId" AS item_id FROM "LotMember" m
      JOIN "Lot" l ON l.id = m."lotId"
      WHERE m."organizationId" = ${organizationId}::uuid AND m."removedAt" IS NULL AND l."commercialStatus" IN ('OFFERED','SOLD','UNSOLD')
    ),
    sales AS (
      -- a combined lot's sale is split equally between its books so nothing is counted twice
      SELECT x.item_id, count(*)::int AS n, sum(x.share)::float8 AS value FROM (
        SELECT p."inventoryItemId" AS item_id, p."hammerPrice"::float8 AS share FROM "Purchase" p
        WHERE p."organizationId" = ${organizationId}::uuid AND p.status = 'ACTIVE' AND p."lotId" IS NULL AND p."inventoryItemId" IS NOT NULL
        UNION ALL
        SELECT m."inventoryItemId", p."hammerPrice"::float8 / GREATEST((SELECT count(*) FROM "LotMember" m2 WHERE m2."lotId" = p."lotId" AND m2."removedAt" IS NULL), 1)
        FROM "Purchase" p JOIN "LotMember" m ON m."lotId" = p."lotId" AND m."removedAt" IS NULL
        WHERE p."organizationId" = ${organizationId}::uuid AND p.status = 'ACTIVE' AND p."lotId" IS NOT NULL
      ) x GROUP BY x.item_id
    )
    SELECT pc.name,
      count(*)::int AS items,
      count(o.item_id)::int AS offered,
      count(s.item_id)::int AS sold,
      COALESCE(sum(s.n), 0)::int AS sales,
      sum(s.value)::float8 AS total,
      avg(s.value)::float8 AS average
    FROM primary_cat pc
    LEFT JOIN offered o ON o.item_id = pc.item_id
    LEFT JOIN sales s ON s.item_id = pc.item_id
    GROUP BY pc.name
    ORDER BY total DESC NULLS LAST, items DESC`;
  return rows.map((r) => ({
    category: r.name ?? "ללא קטגוריה",
    items: r.items,
    offered: r.offered,
    sold: r.sold,
    sellThrough: r.offered ? Math.round((Math.min(r.sold, r.offered) / r.offered) * 1000) / 10 : null,
    salesValue: r.total === null ? 0 : Math.round(r.total * 100) / 100,
    averagePrice: r.average === null ? null : Math.round(r.average * 100) / 100,
  }));
}
