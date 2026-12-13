import "server-only";
import type { Prisma } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError, forbidden } from "../errors";
import { asJson } from "../json";
import { canUser, type Permission } from "../auth/permissions";
import type { Principal, UserPrincipal } from "../auth/principal";
import { formatRate, sameRate } from "@/lib/commission";

/*
 * What the finance services share: the permission gate, the financial audit trail, what is locked, and the hooks
 * that give a book its commission when it is received or changes hands. Nothing here imports the inventory services
 * (they call these hooks).
 */

export function need(user: UserPrincipal, permission: Permission) {
  if (!canUser(user, permission)) throw forbidden();
}

export interface FinanceEventInput {
  action: string;
  consignorId?: string | null;
  inventoryItemId?: string | null;
  lotId?: string | null;
  settlementId?: string | null;
  batchId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

export async function financeEvents(tx: Tx, principal: Principal, events: FinanceEventInput[]) {
  if (!events.length) return;
  await tx.financeEvent.createMany({
    data: events.map((e) => ({
      organizationId: principal.organizationId,
      userId: principal.kind === "user" ? principal.userId : null,
      action: e.action,
      consignorId: e.consignorId ?? null,
      inventoryItemId: e.inventoryItemId ?? null,
      lotId: e.lotId ?? null,
      settlementId: e.settlementId ?? null,
      batchId: e.batchId ?? null,
      before: e.before === undefined ? undefined : asJson(e.before),
      after: e.after === undefined ? undefined : asJson(e.after),
      reason: e.reason ?? null,
    })),
  });
}

export const rateText = (d: Prisma.Decimal | null | undefined): string | null => (d === null || d === undefined ? null : d.toFixed(2).replace(/\.?0+$/, ""));

/* ───────────────────────── locks ───────────────────────── */

export const todayIso = () => new Date().toISOString().slice(0, 10);

/** Catalogs whose commission terms are closed: published for good by a person, sale finished, or the sale date passed. */
export function catalogTermsClosed(c: { id: string; saleFinishedAt: Date | null; saleDate: Date | null }, locked: Set<string>) {
  return locked.has(c.id) || !!c.saleFinishedAt || (!!c.saleDate && c.saleDate.toISOString().slice(0, 10) < todayIso());
}

export async function lockedCatalogIds(orgId: string, tx: Tx = db): Promise<Set<string>> {
  return new Set((await tx.catalogCommissionLock.findMany({ where: { organizationId: orgId }, select: { catalogId: true } })).map((r) => r.catalogId));
}

/** Why the commission of a book cannot be changed in the ordinary way (only a documented correction can). */
export async function lockReasons(orgId: string, itemIds: string[], tx: Tx = db): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!itemIds.length) return out;
  const [sold, legacy, terms, locked] = await Promise.all([
    tx.inventoryItem.findMany({ where: { id: { in: itemIds }, commercialStatus: "SOLD" }, select: { id: true } }),
    tx.purchase.findMany({ where: { organizationId: orgId, status: "ACTIVE", inventoryItemId: { in: itemIds } }, select: { inventoryItemId: true } }),
    tx.lotMember.findMany({
      where: { inventoryItemId: { in: itemIds }, removedAt: null },
      select: { inventoryItemId: true, isActive: true, lot: { select: { commercialStatus: true, purchases: { where: { status: "ACTIVE" }, select: { id: true } }, catalog: { select: { id: true, number: true, saleDate: true, saleFinishedAt: true } } } } },
    }),
    lockedCatalogIds(orgId, tx),
  ]);
  for (const m of terms) {
    if (m.isActive && catalogTermsClosed(m.lot.catalog, locked)) out.set(m.inventoryItemId, `תנאי העמלה של קטלוג ${m.lot.catalog.number} נעולים`);
    if (m.lot.purchases.length) out.set(m.inventoryItemId, "הספר נמכר");
  }
  for (const s of sold) out.set(s.id, "הספר נמכר");
  for (const l of legacy) out.set(l.inventoryItemId!, "הספר נמכר");
  return out;
}

/* ───────────────────────── automatic commission of a book ───────────────────────── */

/** A new book takes its consignor's default rate by itself. No default = no row = "not set yet". */
export async function applyDefaultToNewItemTx(tx: Tx, principal: Principal, itemId: string, consignorId: string) {
  const a = await tx.consignorAgreement.findUnique({ where: { consignorId } });
  if (!a?.defaultRate) return;
  await tx.itemCommission.create({
    data: { inventoryItemId: itemId, organizationId: principal.organizationId, rate: a.defaultRate, source: "DEFAULT", agreementVersion: a.version, setById: principal.kind === "user" ? principal.userId : null },
  });
  await financeEvents(tx, principal, [{ action: "commission.default_applied", consignorId, inventoryItemId: itemId, after: { rate: rateText(a.defaultRate), source: "DEFAULT" } }]);
}

/**
 * A book moved to another consignor: the old consignor's terms do not travel with it. It takes the new one's default
 * (or becomes "not set"). A sold or locked book keeps what it had - its history is not rewritten.
 */
export async function followConsignorTx(tx: Tx, principal: Principal, itemId: string, consignorId: string) {
  if ((await lockReasons(principal.organizationId, [itemId], tx)).has(itemId)) return;
  const [now, a] = await Promise.all([tx.itemCommission.findUnique({ where: { inventoryItemId: itemId } }), tx.consignorAgreement.findUnique({ where: { consignorId } })]);
  const rate = a?.defaultRate ?? null;
  if (!now && !rate) return;
  const next = { rate, source: rate ? ("DEFAULT" as const) : null, agreementVersion: rate ? a!.version : null, setById: principal.kind === "user" ? principal.userId : null, setAt: new Date() };
  await tx.itemCommission.upsert({
    where: { inventoryItemId: itemId },
    create: { inventoryItemId: itemId, organizationId: principal.organizationId, ...next },
    update: { ...next, revision: { increment: 1 } },
  });
  if (sameRate(rateText(now?.rate), rateText(rate)) && now?.source === next.source) return;
  await financeEvents(tx, principal, [
    { action: "commission.consignor_changed", consignorId, inventoryItemId: itemId, before: { rate: rateText(now?.rate), source: now?.source ?? null }, after: { rate: rateText(rate), source: next.source }, reason: "הספר הועבר למפקיד אחר" },
  ]);
}

export const describeRate = (r: string | null) => formatRate(r, "ללא עמלה");

export function requireReason(reason: string | null | undefined, what: string): string {
  const r = reason?.trim();
  if (!r || r.length < 2) throw new AppError("VALIDATION", `יש לציין סיבה ל${what}`);
  return r;
}
