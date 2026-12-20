import "server-only";
import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db, type Tx } from "../db";
import { AppError } from "../errors";
import { audit } from "../audit";
import type { Principal } from "../auth/principal";
import { asJson } from "../json";
import { attachIdentities, createCustomerTx, matchCustomer, normEmail, normPhone, type Address } from "../services/customers";
import { INTERNAL, type BidspiritClient } from "./client";
import { connectionOfHouse, platformFor } from "./connection";
import { PlatformError } from "./platform";

/*
 * Pulls the people registered in Bidspirit into the customer list. READ ONLY toward Bidspirit: one search + its result
 * per page. The Bidspirit user id is the permanent buyer id ("bidspirit" / BUYER_ID); never the per-sale bidder number.
 *
 * Columns of a row of the console's user list (checked against a full user read on the live server, 2026-12-15):
 *   0 id · 1 approvalState · 2 email · 3 first name · 4 last name · 9 phone · 10 the house's own user number ·
 *   42 joined (ms) · 43 registration origin. The platform adds columns at the end over time, so the count is a floor.
 */
const COL = { id: 0, approval: 1, email: 2, firstName: 3, lastName: 4, phone: 9, number: 10, joined: 42, origin: 43 };
const MIN_COLUMNS = 44;
const PAGE = 100;
const MAX_USERS = 20_000;

export interface RemoteUser {
  id: string;
  approval: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
  /** the user number inside Bidspirit (not a bidder number) */
  number: string;
  joinedAt: number | null;
  origin: string;
  address: Address | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function contract(what: string): never {
  throw new PlatformError("contract", `מבנה התשובה של ביטספיריט לא מוכר: ${what}`, { operation: "listSellers" });
}

export function parseUserRow(row: unknown, residence: Record<string, unknown>): RemoteUser | null {
  if (!Array.isArray(row) || row.length < MIN_COLUMNS) return null;
  const cell = (i: number) => (row[i] === null || row[i] === undefined ? "" : String(row[i]));
  if (!/^\d+$/.test(cell(COL.id)) || !/^[A-Z_]+$/.test(cell(COL.approval))) return null;
  const joined = Number(cell(COL.joined));
  const r = residence[cell(COL.id)];
  const str = (o: Record<string, unknown>, k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
  let address: Address | null = null;
  if (isRecord(r) && (str(r, "address") || str(r, "city"))) {
    address = { label: "מגורים", line1: str(r, "address"), city: str(r, "city") || undefined, zip: str(r, "zipCode") || undefined, country: str(r, "country") || undefined };
  }
  return {
    id: cell(COL.id),
    approval: cell(COL.approval),
    email: cell(COL.email).trim(),
    firstName: cell(COL.firstName).trim(),
    lastName: cell(COL.lastName).trim(),
    phone: cell(COL.phone).trim(),
    number: cell(COL.number),
    joinedAt: Number.isFinite(joined) && joined > 0 ? joined : null,
    origin: cell(COL.origin),
    address,
  };
}

/** One page of the user list, newest first. The request key lives a very short time: the result is fetched at once. */
async function fetchPage(client: BidspiritClient, skip: number): Promise<{ users: RemoteUser[]; total: number; raw: number }> {
  const pageSessionKey = `${client.houseCode}_${randomBytes(5).toString("hex")}`;
  const requestId = await client.internal(INTERNAL.searchUsers, {
    pageSessionKey,
    searchFieldsOptions: JSON.stringify({ token: "", billDateFrom: null, billDateTo: null }),
    list: "all",
    filterName: "all",
    sortField: "joinedTimeStamp",
    descOrder: "true",
    lang: "he",
    skip: String(skip),
    limit: String(PAGE),
  });
  if (typeof requestId !== "string" || !requestId) contract("החיפוש לא החזיר מזהה בקשה");
  let result: unknown = null;
  for (let i = 0; i < 30 && !result; i++) {
    if (i) await new Promise((r) => setTimeout(r, 700));
    result = await client.internalGet(INTERNAL.searchResult, { pageSessionKey, requestId });
  }
  if (!isRecord(result) || !Array.isArray(result.users)) contract("תוצאת חיפוש הלקוחות לא התקבלה");
  const residence = isRecord(result.residenceAddresses) ? result.residenceAddresses : {};
  const users = result.users.map((u) => parseUserRow(u, residence));
  if (users.some((u) => !u)) contract("מבנה רשימת הלקוחות השתנה");
  return { users: users as RemoteUser[], total: typeof result.count === "number" ? result.count : 0, raw: result.users.length };
}

export interface ImportOptions {
  /** false = never sign in by itself (background looks) */
  autoLogin?: boolean;
  /** false = a rehearsal: everything runs, then the database work is rolled back */
  apply: boolean;
  /** stop after the first page that holds only people already known (newest first) */
  recentOnly?: boolean;
  /** skip people Bidspirit has not approved */
  approvedOnly?: boolean;
  limit?: number;
}

export interface ImportReport {
  applied: boolean;
  total: number;
  read: number;
  created: number;
  linked: number;
  updated: number;
  unchanged: number;
  skipped: number;
  review: { bidspiritId: string; name: string; reason: string }[];
  approvals: Record<string, number>;
}

/** the name given to a buyer a sale notice opened before the person was read from Bidspirit (webhook.ts) */
export const PLACEHOLDER_NAME = /^קונה ביטספיריט \d+$/;

const fullName = (u: RemoteUser) => [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || `לקוח ביטספיריט ${u.id}`;

class Rollback extends Error {}

/** Bidspirit's own word about the user (approval, its user number, origin, joined): kept as it says, never edited here */
async function recordUser(tx: Tx, orgId: string, customerId: string, u: RemoteUser) {
  const data = { customerId, approval: u.approval, userNumber: u.number || null, origin: u.origin || null, joinedAt: u.joinedAt ? new Date(u.joinedAt) : null, syncedAt: new Date() };
  await tx.customerBidspiritUser.upsert({ where: { organizationId_bidspiritId: { organizationId: orgId, bidspiritId: u.id } }, create: { organizationId: orgId, bidspiritId: u.id, ...data }, update: data });
}

async function importOne(tx: Tx, user: Principal, u: RemoteUser, rep: ImportReport) {
  const orgId = user.organizationId;
  const m = await matchCustomer(tx, orgId, { system: "bidspirit", buyerId: u.id, email: u.email, phone: u.phone });
  if (m.kind === "AMBIGUOUS") {
    rep.review.push({ bidspiritId: u.id, name: fullName(u), reason: m.reason });
    return;
  }
  if (m.kind === "NONE") {
    const c = await createCustomerTx(tx, user, { name: fullName(u), email: u.email || null, phone: u.phone || null, addresses: u.address ? [u.address] : [], needsDetails: !normEmail(u.email) && !normPhone(u.phone) }, { system: "bidspirit", buyerId: u.id });
    await tx.saleEvent.create({ data: { organizationId: orgId, customerId: c.id, kind: "CUSTOMER_CREATED", data: asJson({ source: "bidspirit", bidspiritId: u.id }), userId: user.kind === "user" ? user.userId : null } });
    await recordUser(tx, orgId, c.id, u);
    rep.created++;
    return;
  }
  const cur = await tx.customer.findUniqueOrThrow({ where: { id: m.customerId } });
  await recordUser(tx, orgId, cur.id, u);
  const known = await tx.customerExternalIdentity.count({ where: { organizationId: orgId, customerId: cur.id, system: "bidspirit", context: "", kind: "BUYER_ID", externalId: u.id } });
  if (!known) {
    await attachIdentities(tx, orgId, cur.id, { system: "bidspirit", buyerId: u.id });
    rep.linked++;
  }
  // only empty fields are filled: whatever a person typed stays
  const data: Record<string, unknown> = {};
  if (!cur.email && normEmail(u.email)) Object.assign(data, { email: u.email, emailNorm: normEmail(u.email) });
  if (!cur.phone && normPhone(u.phone)) Object.assign(data, { phone: u.phone, phoneNorm: normPhone(u.phone) });
  const addresses = Array.isArray(cur.addresses) ? cur.addresses : [];
  if (!addresses.length && u.address) data.addresses = asJson([u.address]);
  // a customer opened by a sale notice carries a placeholder name: the real one replaces it (never a name a person typed)
  if (PLACEHOLDER_NAME.test(cur.name) && fullName(u) !== cur.name && (u.firstName || u.lastName)) data.name = fullName(u);
  if (cur.needsDetails && (data.emailNorm || data.phoneNorm)) data.needsDetails = false;
  if (Object.keys(data).length) {
    await tx.customer.update({ where: { id: cur.id }, data });
    rep.updated++;
  } else if (known) rep.unchanged++;
}

export async function importBidspiritCustomers(user: Principal, houseId: string, o: ImportOptions): Promise<ImportReport> {
  const conn = await connectionOfHouse(houseId);
  if (!conn) throw new AppError("CONFLICT", "לבית המכירות אין חיבור לביטספיריט");
  const { client } = platformFor(conn, { writes: false, autoLogin: o.autoLogin });

  // read everything first (no database transaction is held open while waiting for Bidspirit)
  const users: RemoteUser[] = [];
  let total = 0;
  for (let skip = 0; skip < MAX_USERS; skip += PAGE) {
    const page = await fetchPage(client, skip);
    total = page.total || total;
    if (o.recentOnly) {
      // "known" = read from Bidspirit before. A buyer a sale notice opened has our identity but was never read: it is not known yet
      const known = await db.customerBidspiritUser.findMany({ where: { organizationId: user.organizationId, bidspiritId: { in: page.users.map((u) => u.id) } }, select: { bidspiritId: true } });
      const ids = new Set(known.map((k) => k.bidspiritId));
      const fresh = page.users.filter((u) => !ids.has(u.id));
      users.push(...fresh);
      if (!fresh.length) break;
    } else users.push(...page.users);
    if (page.raw < PAGE || (o.limit && users.length >= o.limit)) break;
  }
  const picked = o.limit ? users.slice(0, o.limit) : users;

  const rep: ImportReport = { applied: o.apply, total, read: picked.length, created: 0, linked: 0, updated: 0, unchanged: 0, skipped: 0, review: [], approvals: {} };
  for (const u of picked) rep.approvals[u.approval] = (rep.approvals[u.approval] ?? 0) + 1;
  const todo = picked.filter((u) => {
    if (o.approvedOnly && u.approval !== "APPROVED") {
      rep.skipped++;
      return false;
    }
    return true;
  });

  try {
    await db.$transaction(
      async (tx) => {
        for (const u of todo) await importOne(tx, user, u, rep);
        if (!o.apply) throw new Rollback();
        await audit(user, { action: "customer.bidspirit_import", entityType: "settings", entityId: houseId, data: { created: rep.created, linked: rep.linked, updated: rep.updated, review: rep.review.length } }, tx);
      },
      { timeout: 30 * 60_000, maxWait: 30_000 },
    );
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  return rep;
}

/* ───────────────────────── the full record of every user ───────────────────────── */

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function kindLabel(kind: string): string | undefined {
  const base = kind.replace(/^eng_/, "");
  const name = base === "residence" ? "מגורים" : base === "shipping" ? "משלוח" : base;
  return !kind ? undefined : kind.startsWith("eng_") ? `${name} (אנגלית)` : name;
}

/** Bidspirit's addresses (residence, shipping, ...) as ours, each with its own name */
export function addressesOf(full: Record<string, unknown>): Address[] {
  const list = Array.isArray(full.addresses) ? full.addresses : [];
  const out: Address[] = [];
  for (const a of list) {
    if (!isRecord(a)) continue;
    const line1 = str(a.address);
    const city = str(a.city);
    if (!line1 && !city) continue;
    const kind = str(a.name);
    out.push({
      label: kindLabel(kind),
      name: str(a.recipientName) || undefined,
      line1,
      city: city || undefined,
      state: str(a.stateCode) || undefined,
      zip: str(a.zipCode) || undefined,
      country: str(a.country) || str(a.countryCode) || undefined,
    });
  }
  return out;
}

export interface DetailsReport {
  total: number;
  fetched: number;
  failed: { bidspiritId: string; reason: string }[];
}

/**
 * Reads every user's full record (one request each, slowly) and keeps it raw next to the customer. Resumable: users whose
 * record is already kept are skipped unless `again`. Fills the customer's addresses and notes from it (the customer cannot
 * be edited here, so Bidspirit's word stands).
 */
export async function pullBidspiritDetails(user: Principal, houseId: string, o: { again?: boolean; limit?: number; autoLogin?: boolean; say?: (line: string) => void } = {}): Promise<DetailsReport> {
  const conn = await connectionOfHouse(houseId);
  if (!conn) throw new AppError("CONFLICT", "לבית המכירות אין חיבור לביטספיריט");
  const { client } = platformFor(conn, { writes: false, autoLogin: o.autoLogin });
  const rows = await db.customerBidspiritUser.findMany({ where: { organizationId: user.organizationId, ...(o.again ? {} : { details: { equals: Prisma.DbNull } }) }, orderBy: { bidspiritId: "asc" }, take: o.limit, select: { id: true, bidspiritId: true, customerId: true } });
  const rep: DetailsReport = { total: rows.length, fetched: 0, failed: [] };
  for (const r of rows) {
    try {
      const full = await client.internalGet(INTERNAL.userFull, { userId: r.bidspiritId });
      if (!isRecord(full) || String(full.id) !== r.bidspiritId) contract("פרטי המשתמש לא התקבלו כצפוי");
      await db.$transaction(async (tx) => {
        await tx.customerBidspiritUser.update({ where: { id: r.id }, data: { details: asJson(full), detailsAt: new Date() } });
        const addresses = addressesOf(full);
        const cust = await tx.customer.findUniqueOrThrow({ where: { id: r.customerId }, select: { notes: true, addresses: true } });
        const data: Prisma.CustomerUpdateInput = {};
        if (addresses.length) data.addresses = asJson(addresses);
        const notes = str(full.notes);
        if (notes && !cust.notes) data.notes = notes;
        if (Object.keys(data).length) await tx.customer.update({ where: { id: r.customerId }, data });
      });
      rep.fetched++;
      if (rep.fetched % 50 === 0) o.say?.(`נמשכו ${rep.fetched} מתוך ${rep.total}`);
    } catch (err) {
      if (err instanceof PlatformError && (err.kind === "auth" || err.kind === "mfa" || err.kind === "rate_limit")) throw err;
      rep.failed.push({ bidspiritId: r.bidspiritId, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return rep;
}
