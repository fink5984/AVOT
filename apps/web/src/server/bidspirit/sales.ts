import "server-only";
import { z } from "zod";
import { db } from "../db";
import { AppError } from "../errors";
import { audit } from "../audit";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { getCatalogForUser } from "../services/catalogs";
import { connectionOfHouse, environmentOf, noteConnectionError, platformFor, writeBlockers } from "./connection";
import { PlatformError, type RemoteSale } from "./platform";
import { htmlToText } from "./html";
import { AVOT_CURRENCY } from "./mapper";

/*
 * Which platform sale a catalog is published to: a new one (visible, not published to the portal) or an existing
 * one that was read and checked first. Linking writes nothing on the platform; nothing here publishes a sale.
 */

/** the catalog, its house's connection and the live link of that environment */
export async function catalogContext(user: UserPrincipal, catalogId: string) {
  const catalog = await getCatalogForUser(user, catalogId);
  const connection = await connectionOfHouse(catalog.auctionHouseId);
  const environment = connection && (connection.mode === "MOCK" || connection.baseUrl) ? environmentOf(connection) : null;
  const link = environment ? await db.externalSale.findFirst({ where: { catalogId, environment, unlinkedAt: null } }) : null;
  return { catalog, connection, environment, link };
}

/** platform errors become the application's errors (and are remembered on the connection) */
export async function onPlatform<T>(connectionId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    if (err.kind === "auth" || err.kind === "mfa" || err.kind === "stale_client") await noteConnectionError(connectionId, err);
    throw new AppError("CONFLICT", err.message, { platform: err.kind });
  }
}

async function connected(user: UserPrincipal, catalogId: string) {
  const ctx = await catalogContext(user, catalogId);
  if (!ctx.connection || !ctx.environment) throw new AppError("CONFLICT", "לא הוגדר חיבור לביטספיריט לבית המכירות הזה (הגדרות ← אינטגרציות)");
  return { ...ctx, connection: ctx.connection, environment: ctx.environment };
}

export async function remoteSales(user: UserPrincipal, catalogId: string) {
  const { connection, environment } = await connected(user, catalogId);
  const sales = await onPlatform(connection.id, () => platformFor(connection, { writes: false }).platform.listSales());
  const linked = await db.externalSale.findMany({ where: { environment, unlinkedAt: null }, include: { catalog: { select: { id: true, number: true } } } });
  return sales.map((s) => {
    const l = linked.find((x) => x.externalId === s.id);
    return { ...s, linkedCatalog: l ? { id: l.catalog.id, number: l.catalog.number } : null };
  });
}

export const inspectSchema = z
  .object({ saleId: z.string().trim().max(40).optional(), saleNumber: z.string().trim().max(40).optional() })
  .refine((v) => !!v.saleId || !!v.saleNumber, "יש להזין מזהה מכירה או מספר מכירה");

export interface SaleInspection {
  sale: RemoteSale;
  lotsCount: number;
  /** platform lots that have the number of a lot of this catalog and were not made by AVOT */
  collisions: { lotId: string; lotNumber: number; avotTitle: string; remoteTitle: string }[];
  duplicateNumbers: string[];
  problems: string[];
}

/** Read the sale and everything that could go wrong, before linking. Reads only. */
export async function inspectSale(user: UserPrincipal, catalogId: string, input: z.infer<typeof inspectSchema>): Promise<SaleInspection> {
  const { connection, environment } = await connected(user, catalogId);
  const { platform } = platformFor(connection, { writes: false });
  return onPlatform(connection.id, async () => {
    let id = input.saleId;
    if (!id) {
      // the house's commercial number -> the platform's internal id
      const matches = (await platform.listSales()).filter((s) => s.number === input.saleNumber);
      if (!matches.length) throw new AppError("NOT_FOUND", `לא נמצאה בחשבון מכירה מספר ${input.saleNumber}`);
      if (matches.length > 1) throw new AppError("CONFLICT", `יש כמה מכירות במספר ${input.saleNumber}. יש לבחור לפי מזהה.`);
      id = matches[0]!.id;
    }
    const sale = await platform.getSale(id);
    if (!sale) throw new AppError("NOT_FOUND", `מכירה ${id} לא נמצאה בבית המכירות המחובר`);
    const lots = await platform.listLots(sale.id);
    const ours = await db.lot.findMany({ where: { catalogId, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, select: { id: true, lotNumber: true, title: true } });
    const collisions = ours.flatMap((l) => {
      const r = lots.find((x) => Number(x.itemIndex) === l.lotNumber);
      return r ? [{ lotId: l.id, lotNumber: l.lotNumber, avotTitle: l.title, remoteTitle: String(r.fields.mainLangName || htmlToText(String(r.fields.mainLangDesc ?? "")).split("\n")[0]) }] : [];
    });
    const seen = new Set<string>();
    const duplicateNumbers = [...new Set(lots.map((l) => l.itemIndex).filter((n) => (seen.has(n) ? true : (seen.add(n), false))))];
    const problems: string[] = [];
    const other = await db.externalSale.findFirst({ where: { environment, externalId: sale.id, unlinkedAt: null, catalogId: { not: catalogId } }, include: { catalog: { select: { number: true } } } });
    if (other) problems.push(`המכירה כבר מקושרת לקטלוג ${other.catalog.number}`);
    if (sale.currency && sale.currency.toUpperCase() !== AVOT_CURRENCY) problems.push(`המכירה מוגדרת במטבע ${sale.currency}, ומחירי אבות בדולר`);
    return { sale, lotsCount: lots.length, collisions, duplicateNumbers, problems };
  });
}

export const linkSchema = z.object({
  saleId: z.string().trim().min(1).max(40),
  /** the person states the currency when the platform's answer does not carry it */
  declaredCurrency: z.literal("USD").optional(),
});

export async function linkSale(user: UserPrincipal, catalogId: string, input: z.infer<typeof linkSchema>, createdHere = false) {
  const { connection, environment, link } = await connected(user, catalogId);
  if (link) throw new AppError("CONFLICT", "הקטלוג כבר מקושר למכירה. יש לנתק אותה קודם.");
  const check = await inspectSale(user, catalogId, { saleId: input.saleId });
  if (check.problems.length) throw new AppError("CONFLICT", check.problems.join(". "));
  if (!check.sale.currency && !input.declaredCurrency) throw new AppError("CONFIRMATION_REQUIRED", "ביטספיריט לא החזיר את מטבע המכירה. יש לאשר שהמכירה מוגדרת בדולר.", { code: "DECLARE_CURRENCY" });
  const categories = await onPlatform(connection.id, () => platformFor(connection, { writes: false }).platform.listCategories(check.sale.id)).catch(() => []);
  // a catalog already published on Bidspirit locks at once
  await db.catalog.updateMany({ where: { id: catalogId }, data: { publishedAt: check.sale.catalogPublished ? new Date() : null } });
  const sale = await db.externalSale.create({
    data: {
      organizationId: user.organizationId,
      catalogId,
      connectionId: connection.id,
      environment,
      externalId: check.sale.id,
      externalNumber: check.sale.number,
      name: check.sale.name,
      currency: check.sale.currency ?? input.declaredCurrency ?? null,
      currencyDeclared: !check.sale.currency,
      createdHere,
      categories: asJson(categories),
      linkedById: user.userId,
    },
  });
  if (connection.mode !== "MOCK") await db.catalog.update({ where: { id: catalogId }, data: { externalRef: sale.externalId } });
  await audit(user, { action: "bidspirit.sale_linked", entityType: "catalog", entityId: catalogId, data: { saleId: sale.externalId, environment, createdHere, existingLots: check.lotsCount } });
  return sale;
}

export const createSaleSchema = z.object({
  name: z.string().trim().min(2).max(200),
  number: z.string().trim().min(1).max(30),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "תאריך לא תקין"),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "שעה לא תקינה"),
});

/** why a new sale cannot be created from here (empty = it can) */
export function createSaleBlockers(connection: Parameters<typeof writeBlockers>[0]) {
  return writeBlockers(connection, ["createSale"]);
}

export async function createSale(user: UserPrincipal, catalogId: string, input: z.infer<typeof createSaleSchema>) {
  const { connection, link } = await connected(user, catalogId);
  if (link) throw new AppError("CONFLICT", "הקטלוג כבר מקושר למכירה");
  const blockers = createSaleBlockers(connection);
  if (blockers.length) throw new AppError("CONFLICT", `יצירת מכירה אינה זמינה: ${blockers.join(". ")}`);
  const { platform } = platformFor(connection, { writes: true });
  const id = await onPlatform(connection.id, async () => {
    const existing = (await platform.listSales()).find((s) => s.number === input.number);
    if (existing) throw new AppError("CONFLICT", `כבר קיימת בביטספיריט מכירה מספר ${input.number} (מזהה ${existing.id}). אפשר לקשר אליה.`);
    try {
      return await platform.createSale({ ...input, currency: AVOT_CURRENCY });
    } catch (err) {
      // a sale that was opened and not completed is named; otherwise it is simply not known whether one was opened
      if (err instanceof PlatformError && err.opts.outcomeUnknown) throw new AppError("CONFLICT", err.opts.saleId ? err.message : "לא ידוע אם המכירה נוצרה. בדקו ברשימת המכירות לפני ניסיון נוסף.");
      throw err;
    }
  });
  await audit(user, { action: "bidspirit.sale_created", entityType: "catalog", entityId: catalogId, data: { saleId: id, number: input.number } });
  const sale = await linkSale(user, catalogId, { saleId: id }, true);
  return db.externalSale.update({ where: { id: sale.id }, data: { autoSync: true, autoSyncById: user.userId } });
}

export async function unlinkSale(user: UserPrincipal, catalogId: string) {
  const { link } = await connected(user, catalogId);
  if (!link) throw new AppError("CONFLICT", "הקטלוג אינו מקושר למכירה");
  const active = await db.syncRun.findFirst({ where: { saleId: link.id, status: { in: ["QUEUED", "RUNNING", "NEEDS_ATTENTION"] } } });
  if (active) throw new AppError("CONFLICT", "יש סנכרון פעיל. יש לסיים או לבטל אותו לפני הניתוק.");
  await db.externalSale.update({ where: { id: link.id }, data: { unlinkedAt: new Date() } });
  await audit(user, { action: "bidspirit.sale_unlinked", entityType: "catalog", entityId: catalogId, data: { saleId: link.externalId } });
}
