import "server-only";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import type { UserPrincipal } from "../auth/principal";
import { canUser, type Permission } from "../auth/permissions";
import { canSeeHouse } from "../auth/houses";

/*
 * "מרכז משימות": one working layer over the data the system already has - never a task engine, never a copy of a book or
 * of a status. A task group is simply a QUESTION asked of the existing tables ("which books have photoStatus NEEDS_RESHOOT",
 * "which books have an open review note"); the count is a count of that question and the list is its answer, opened in the
 * existing book / lot / warehouse screens. A book can answer several questions, so the groups are never added up.
 *
 * What a person sees is decided by what they may do, with the permissions that already exist (a photographer: photography;
 * an editor: editing, review, notes, consignors' corrections; warehouse: picking and packing; an admin: everything). A book
 * whose catalog text its consignor manages is never an editing task for the staff - it is the consignor's own task.
 *
 * "Waiting time" is the time since the book entered the state, read from the status history (InventoryStatusEvent), the
 * analysis run, the note or the request - or from a date column of the book - and never invented: when no start is known
 * the book is listed without a waiting time.
 */

export type TaskArea = "photo" | "ai" | "edit" | "consignor" | "warehouse";

type Ctx = { orgId: string };
type SinceFn = (ids: string[], ctx: Ctx) => Promise<Map<string, Date>>;

interface GroupDef {
  key: string;
  label: string;
  /** one short sentence: exactly what the group counts */
  hint: string;
  area: TaskArea;
  /** the permission that makes the group relevant to a person */
  perm: Permission;
  /** a task waiting longer than this many hours is flagged as long-running */
  longHours: number;
  where: Prisma.InventoryItemWhereInput;
  /** the book is sold / shipped: still a task (warehouse groups) */
  includeSold?: boolean;
  since: SinceFn;
}

const ACTIVE_ACCOUNT = { portalUsers: { some: { role: "CONSIGNOR" as const, status: "ACTIVE" as const, portalReadOnly: false } } };
/** the consignor manages the catalog text (the setting is on and an account is active) */
const MANAGED: Prisma.InventoryItemWhereInput = { consignor: { is: { selfManagedCatalog: true, ...ACTIVE_ACCOUNT } } };
const NOT_MANAGED: Prisma.InventoryItemWhereInput = { NOT: MANAGED };

/** the time of the latest status event that put the book in the status it is in now */
const statusSince = (dimension: "PHOTO" | "REVIEW", to: string): SinceFn => async (ids) => {
  const rows = await db.inventoryStatusEvent.groupBy({ by: ["inventoryItemId"], where: { inventoryItemId: { in: ids }, dimension, toStatus: to }, _max: { createdAt: true } });
  return new Map(rows.filter((r) => r._max.createdAt).map((r) => [r.inventoryItemId, r._max.createdAt!]));
};

const column = (field: "receivedAt" | "photoCompletedAt" | "updatedAt"): SinceFn => async (ids) => {
  const rows = await db.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, [field]: true } as never });
  return new Map((rows as unknown as { id: string; [k: string]: Date | string | null }[]).filter((r) => r[field]).map((r) => [r.id, r[field] as Date]));
};

const analysisSince = (field: "createdAt" | "finishedAt"): SinceFn => async (ids) => {
  const items = await db.inventoryItem.findMany({ where: { id: { in: ids }, aiRunId: { not: null } }, select: { id: true, aiRunId: true } });
  const runs = await db.inventoryAnalysis.findMany({ where: { id: { in: items.map((i) => i.aiRunId!) } }, select: { id: true, createdAt: true, finishedAt: true } });
  const byRun = new Map(runs.map((r) => [r.id, r]));
  const out = new Map<string, Date>();
  for (const i of items) {
    const r = byRun.get(i.aiRunId!);
    const d = r ? (field === "finishedAt" ? (r.finishedAt ?? r.createdAt) : r.createdAt) : null;
    if (d) out.set(i.id, d);
  }
  return out;
};

const openNoteSince: SinceFn = async (ids) => {
  const rows = await db.itemReviewNote.groupBy({ by: ["inventoryItemId"], where: { inventoryItemId: { in: ids }, status: "OPEN" }, _min: { createdAt: true } });
  return new Map(rows.filter((r) => r._min.createdAt).map((r) => [r.inventoryItemId, r._min.createdAt!]));
};

const requestSince = (status: "SUBMITTED" | "IN_REVIEW"): SinceFn => async (ids) => {
  const rows = await db.consignorChangeRequest.groupBy({ by: ["inventoryItemId"], where: { inventoryItemId: { in: ids }, status }, _min: { submittedAt: true, reviewStartedAt: true } });
  return new Map(rows.map((r) => [r.inventoryItemId, (status === "IN_REVIEW" ? (r._min.reviewStartedAt ?? r._min.submittedAt) : r._min.submittedAt)!]).filter(([, d]) => !!d) as [string, Date][]);
};

const pickSince = (statuses: ("OPEN" | "PICKED" | "PACKED")[], field: "createdAt" | "pickedAt"): SinceFn => async (ids) => {
  const rows = await db.pickTask.groupBy({ by: ["inventoryItemId"], where: { inventoryItemId: { in: ids }, status: { in: statuses } }, _min: { createdAt: true, pickedAt: true } });
  const out = new Map<string, Date>();
  for (const r of rows) {
    const d = r._min?.[field] ?? r._min?.createdAt;
    if (d) out.set(r.inventoryItemId, d);
  }
  return out;
};

const NOT_AI_ACTIVE = { aiStatus: { notIn: ["QUEUED", "RUNNING"] as ("QUEUED" | "RUNNING")[] } };

export const TASK_GROUPS: GroupDef[] = [
  // ── photography
  { key: "photo_waiting", label: "ממתינים לצילום", hint: "ספרים שנקלטו ועדיין לא התחיל צילומם", area: "photo", perm: "photo.capture", longHours: 72, where: { photoStatus: "NOT_STARTED" }, since: column("receivedAt") },
  { key: "photo_in_progress", label: "בתהליך צילום", hint: "ספרים שהצילום שלהם התחיל ולא הסתיים", area: "photo", perm: "photo.capture", longHours: 24, where: { photoStatus: "IN_PROGRESS" }, since: statusSince("PHOTO", "IN_PROGRESS") },
  { key: "photo_completion", label: "ממתינים להשלמת צילום", hint: "הצילום בוצע וממתין לאישור שסדרת התמונות שלמה", area: "photo", perm: "photo.capture", longHours: 24, where: { photoStatus: "PENDING_REVIEW" }, since: statusSince("PHOTO", "PENDING_REVIEW") },
  { key: "photo_reshoot", label: "דורשים צילום חוזר", hint: "ספרים שסומנו לצילום חוזר", area: "photo", perm: "photo.capture", longHours: 48, where: { photoStatus: "NEEDS_RESHOOT" }, since: statusSince("PHOTO", "NEEDS_RESHOOT") },
  // ── AI
  { key: "ai_waiting", label: "ממתינים לניתוח AI", hint: "הצילום הושלם והספר טרם נותח", area: "ai", perm: "ai.analyze", longHours: 24, where: { photoStatus: "COMPLETED", aiStatus: "NOT_RUN", aiCompletedAt: null, reviewStatus: "NOT_STARTED" }, since: column("photoCompletedAt") },
  { key: "ai_running", label: "ניתוחי AI בתור או בעיבוד", hint: "ניתוח שנשלח וטרם הסתיים", area: "ai", perm: "ai.analyze", longHours: 0.5, where: { aiStatus: { in: ["QUEUED", "RUNNING"] } }, since: analysisSince("createdAt") },
  { key: "ai_failed", label: "ניתוחי AI שנכשלו", hint: "הניתוח האחרון של הספר נכשל", area: "ai", perm: "ai.analyze", longHours: 12, where: { aiStatus: "FAILED" }, since: analysisSince("finishedAt") },
  // ── editing and review (never the books whose text the consignor manages)
  { key: "edit_waiting", label: "ממתינים לעריכת פרטים", hint: "הניתוח הסתיים והספר ממתין שאדם יתחיל לבדוק", area: "edit", perm: "item.review", longHours: 72, where: { reviewStatus: "PENDING_REVIEW", ...NOT_MANAGED }, since: statusSince("REVIEW", "PENDING_REVIEW") },
  { key: "in_review", label: "בבדיקה", hint: "הבדיקה האנושית התחילה ולא אושרה", area: "edit", perm: "item.review", longHours: 120, where: { reviewStatus: "IN_REVIEW", ...NOT_MANAGED }, since: statusSince("REVIEW", "IN_REVIEW") },
  { key: "approve_waiting", label: "ממתינים לאישור סופי", hint: "בבדיקה, הצילום הושלם ואין פעולת AI פעילה: אפשר לאשר", area: "edit", perm: "item.review.approve", longHours: 72, where: { reviewStatus: "IN_REVIEW", photoStatus: "COMPLETED", ...NOT_AI_ACTIVE, ...NOT_MANAGED }, since: statusSince("REVIEW", "IN_REVIEW") },
  { key: "open_notes", label: "הערות בדיקה פתוחות", hint: "ספרים עם הערה לבדיקה שטרם טופלה", area: "edit", perm: "reviewNote.resolve", longHours: 168, where: { reviewNotes: { some: { status: "OPEN" } } }, since: openNoteSince },
  // ── consignors
  { key: "consignor_submitted", label: "תיקוני מפקידים ממתינים לבדיקה", hint: "המפקיד שלח תיקון וטרם התחיל טיפול", area: "consignor", perm: "consignorChange.decide", longHours: 48, where: { consignorChangeRequests: { some: { status: "SUBMITTED" } } }, since: requestSince("SUBMITTED") },
  { key: "consignor_in_review", label: "תיקוני מפקידים בטיפול", hint: "תיקון של מפקיד שהטיפול בו התחיל", area: "consignor", perm: "consignorChange.decide", longHours: 72, where: { consignorChangeRequests: { some: { status: "IN_REVIEW" } } }, since: requestSince("IN_REVIEW") },
  { key: "self_managed_waiting", label: "ממתינים לאישור עצמאי של המפקיד", hint: "תוכן בניהול עצמאי של המפקיד, הצילום הושלם והמפקיד טרם אישר", area: "consignor", perm: "consignorPortal.manage", longHours: 168, where: { reviewStatus: { not: "APPROVED" }, photoStatus: "COMPLETED", ...MANAGED }, since: column("photoCompletedAt") },
  // ── warehouse
  { key: "pick_waiting", label: "ממתינים לליקוט", hint: "משימת ליקוט פתוחה", area: "warehouse", perm: "pick.fulfil", longHours: 48, includeSold: true, where: { pickTasks: { some: { status: "OPEN" } } }, since: pickSince(["OPEN"], "createdAt") },
  { key: "pack_ship_waiting", label: "ממתינים לאריזה או למשלוח", hint: "לוקטו או נארזו וטרם יצאו", area: "warehouse", perm: "shipment.prepare", longHours: 72, includeSold: true, where: { pickTasks: { some: { status: { in: ["PICKED", "PACKED"] } } } }, since: pickSince(["PICKED", "PACKED"], "pickedAt") },
];

export const taskGroupDef = (key: string) => TASK_GROUPS.find((g) => g.key === key) ?? null;
/** the groups this person may see: by what they may do */
export const visibleGroups = (user: UserPrincipal) => TASK_GROUPS.filter((g) => canUser(user, g.perm));

export const taskQuerySchema = z.object({
  group: z.string().max(40).optional(),
  consignorId: z.string().uuid().optional(),
  houseId: z.string().uuid().optional(),
  catalogId: z.string().uuid().optional(),
  /** "waiting" = the longest waiting first (default), "updated" = the most recently changed first */
  sort: z.enum(["waiting", "updated"]).default("waiting"),
  page: z.coerce.number().int().min(1).max(500).default(1),
});
export type TaskQuery = z.infer<typeof taskQuerySchema>;

const PAGE = 50;
/** the longest list that is sorted by waiting time in memory (the count is always exact) */
const CAP = 3000;

async function baseWhere(user: UserPrincipal, g: GroupDef, q: TaskQuery): Promise<Prisma.InventoryItemWhereInput> {
  const and: Prisma.InventoryItemWhereInput[] = [{ organizationId: user.organizationId, deletionRequestedAt: null }, g.where];
  // work still to do on stock: a sold or shipped book is not a photography / editing task (the warehouse groups are about exactly those)
  if (!g.includeSold) and.push({ commercialStatus: { not: "SOLD" }, physicalStatus: { not: "SHIPPED" } });
  if (q.consignorId) and.push({ consignorId: q.consignorId });
  // house / catalog: only what this person may see (a restricted user never filters by, or sees, another house)
  if (q.houseId && canSeeHouse(user, q.houseId)) and.push({ lotMemberships: { some: { isActive: true, removedAt: null, lot: { catalog: { auctionHouseId: q.houseId } } } } });
  if (q.catalogId) {
    const cat = await db.catalog.findFirst({ where: { id: q.catalogId, organizationId: user.organizationId }, select: { auctionHouseId: true } });
    if (cat && canSeeHouse(user, cat.auctionHouseId)) and.push({ lotMemberships: { some: { isActive: true, removedAt: null, lot: { catalogId: q.catalogId } } } });
  }
  return { AND: and };
}

export interface TaskGroupSummary {
  key: string;
  label: string;
  hint: string;
  area: TaskArea;
  count: number;
  /** tasks waiting longer than the group's limit */
  long: number;
  /** how long the longest waiting one has waited (hours) */
  oldestHours: number | null;
}

const hoursSince = (d: Date, now: number) => Math.max(0, (now - d.getTime()) / 3_600_000);

async function sinceOf(g: GroupDef, ids: string[], orgId: string) {
  const out = new Map<string, Date>();
  for (let i = 0; i < ids.length; i += 1000) for (const [k, v] of await g.since(ids.slice(i, i + 1000), { orgId })) out.set(k, v);
  return out;
}

/** The count of every group this person may see, and how many of them have waited long. */
export async function taskSummary(user: UserPrincipal, q: TaskQuery): Promise<TaskGroupSummary[]> {
  const groups = visibleGroups(user);
  const now = Date.now();
  const one = async (g: GroupDef): Promise<TaskGroupSummary> => {
    const where = await baseWhere(user, g, q);
    const [count, ids] = await Promise.all([db.inventoryItem.count({ where }), db.inventoryItem.findMany({ where, select: { id: true }, take: CAP, orderBy: { updatedAt: "desc" } })]);
    const since = ids.length ? await sinceOf(g, ids.map((i) => i.id), user.organizationId) : new Map<string, Date>();
    const waits = [...since.values()].map((d) => hoursSince(d, now));
    return { key: g.key, label: g.label, hint: g.hint, area: g.area, count, long: waits.filter((h) => h > g.longHours).length, oldestHours: waits.length ? Math.max(...waits) : null };
  };
  // a few at a time: the connection pool is shared with everybody else
  const out: TaskGroupSummary[] = [];
  for (let i = 0; i < groups.length; i += 4) out.push(...(await Promise.all(groups.slice(i, i + 4).map(one))));
  return out;
}

export interface TaskRow {
  id: string;
  inventoryNumber: string;
  title: string;
  consignor: { id: string; name: string } | null;
  /** where it sits in a catalog, when it does and the person may see it */
  catalog: { id: string; number: string; name: string; house: string; lotId: string; lotNumber: number } | null;
  photoStatus: string;
  reviewStatus: string;
  /** when it entered the state (null = not known) */
  since: string | null;
  waitingHours: number | null;
  long: boolean;
  updatedAt: string;
  /** the existing screen to open: the lot (book workspace) when it is in a catalog, else the book in the inventory */
  href: string;
  action: { label: string; href: string } | null;
}

export async function taskList(user: UserPrincipal, q: TaskQuery) {
  const g = q.group ? taskGroupDef(q.group) : null;
  if (!g || !canUser(user, g.perm)) return null;
  const where = await baseWhere(user, g, q);
  const [total, rows] = await Promise.all([
    db.inventoryItem.count({ where }),
    db.inventoryItem.findMany({
      where,
      take: CAP,
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        inventoryNumber: true,
        title: true,
        updatedAt: true,
        photoStatus: true,
        reviewStatus: true,
        consignor: { select: { id: true, name: true } },
        lotMemberships: {
          where: { isActive: true, removedAt: null },
          take: 1,
          select: { lot: { select: { id: true, lotNumber: true, catalog: { select: { id: true, number: true, name: true, auctionHouseId: true, auctionHouse: { select: { name: true } } } } } } },
        },
      },
    }),
  ]);
  const since = await sinceOf(g, rows.map((r) => r.id), user.organizationId);
  const now = Date.now();
  let items = rows.map((r) => {
    const lot = r.lotMemberships[0]?.lot;
    const visible = lot && canSeeHouse(user, lot.catalog.auctionHouseId) ? lot : null;
    const s = since.get(r.id) ?? null;
    const hrs = s ? hoursSince(s, now) : null;
    const photoGroup = g.area === "photo";
    return {
      id: r.id,
      inventoryNumber: r.inventoryNumber,
      title: r.title,
      consignor: r.consignor,
      catalog: visible ? { id: visible.catalog.id, number: visible.catalog.number, name: visible.catalog.name, house: visible.catalog.auctionHouse.name, lotId: visible.id, lotNumber: visible.lotNumber } : null,
      photoStatus: r.photoStatus,
      reviewStatus: r.reviewStatus,
      since: s?.toISOString() ?? null,
      waitingHours: hrs,
      long: hrs !== null && hrs > g.longHours,
      updatedAt: r.updatedAt.toISOString(),
      href: g.area === "warehouse" || !visible ? `/inventory/${r.id}` : `/lots/${visible.id}`,
      action: photoGroup && canUser(user, "photo.capture") ? { label: "לצילום", href: `/capture/${r.id}` } : null,
    } satisfies TaskRow;
  });
  items =
    q.sort === "updated"
      ? items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      : // longest waiting first; a book without a known start goes last
        items.sort((a, b) => (b.waitingHours ?? -1) - (a.waitingHours ?? -1));
  const start = (q.page - 1) * PAGE;
  return { group: { key: g.key, label: g.label, hint: g.hint, area: g.area, longHours: g.longHours }, total, shown: items.length, capped: total > CAP, page: q.page, pages: Math.max(1, Math.ceil(items.length / PAGE)), rows: items.slice(start, start + PAGE) };
}

/** What the filters offer: only what this person may see. */
export async function taskFilters(user: UserPrincipal) {
  const [houses, consignors] = await Promise.all([
    db.auctionHouse.findMany({ where: { organizationId: user.organizationId }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } }),
    canUser(user, "consignor.view") ? db.consignor.findMany({ where: { organizationId: user.organizationId, archivedAt: null }, orderBy: { name: "asc" }, take: 500, select: { id: true, name: true } }) : Promise.resolve([]),
  ]);
  const visibleHouses = houses.filter((h) => canSeeHouse(user, h.id));
  const catalogs = canUser(user, "catalog.view")
    ? await db.catalog.findMany({ where: { organizationId: user.organizationId, auctionHouseId: { in: visibleHouses.map((h) => h.id) }, status: { not: "ARCHIVED" } }, orderBy: [{ createdAt: "desc" }], take: 200, select: { id: true, number: true, name: true, auctionHouseId: true } })
    : [];
  return { houses: visibleHouses, consignors, catalogs };
}
