import "server-only";
import { z } from "zod";
import { db } from "../db";
import type { UserPrincipal } from "../auth/principal";
import { forbidden } from "../errors";
import { IL_TZ, daysOf, israelDate, previousRange, rangeFor, type Range, type RangePreset } from "@/lib/israel-time";
import { METRICS, metricDef, type MetricId } from "@/lib/productivity-metrics";

/*
 * "תפוקת עובדים" (system admin only). Everything is read from what the system already records: the activity log, the
 * saved book versions' companions (status events), the photographs, the warehouse movements and the picking tasks - and
 * every measurement keeps OPERATIONS and BOOKS apart (a book autosaved twenty times is twenty operations and one book).
 *
 *   - an automatic AI step is never a person's edit (AI results are shown on their own, as the system's);
 *   - a consignor's actions are never an employee's (shown on their own);
 *   - restoring a version, deleting a photo, undoing an analysis are marked as such and never counted as new work;
 *   - the first approval of a book is apart from the later ones;
 *   - working hours are never estimated from the gaps between events;
 *   - where the data does not exist (the feature is newer than the period) the figure is "לא זמין", never zero.
 */

/** one counted thing somebody did */
export interface Ev {
  metric: MetricId;
  userId: string;
  itemId: string | null;
  at: Date;
  /** what exactly: for the drill-down ("אישור ראשון", "שמירה אוטומטית") */
  note?: string;
  /** a later approval of a book that had been approved before */
  repeat?: boolean;
  /** the work was cancelled afterwards (a photo moved to the recycle bin) */
  cancelled?: boolean;
  /** one thing seen through several events (a request, a note): counted once per this key */
  key?: string;
}

const AUDIT_ACTIONS = ["inventory.created", "inventory.updated", "item_review.started", "item_review.approved", "item_review.reapproved", "consignor_change.approved", "consignor_change.partially_approved", "consignor_change.rejected", "review_note.verified", "review_note.not_verified"] as const;

export const filterSchema = z.object({
  preset: z.enum(["today", "week", "month", "custom"]).default("today"),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  role: z.enum(["ADMIN", "EDITOR", "PHOTOGRAPHER", "WAREHOUSE", "VIEWER"]).optional(),
  userId: z.string().uuid().optional(),
  metric: z.string().max(30).optional(),
  compare: z.coerce.boolean().optional(),
});
export type ProductivityFilter = z.infer<typeof filterSchema>;

export function assertAdmin(user: UserPrincipal) {
  // the role itself: no permission can be granted that opens this screen
  if (user.role !== "ADMIN") throw forbidden();
}

export function resolveRange(f: ProductivityFilter, now = new Date()): Range {
  return rangeFor(f.preset as RangePreset, now, f.from && f.to ? { from: f.from, to: f.to } : undefined);
}

const MAX_ROWS = 200_000;

interface AuditRow {
  id: string;
  userId: string | null;
  action: string;
  item: string | null;
  at: Date;
  via: string | null;
  restored: boolean;
  auto: string | null;
  request: string | null;
  note: string | null;
}

/** Every counted event of the period (one query per source; the log's long texts are never read). */
export async function loadEvents(orgId: string, r: Range): Promise<{ events: Ev[]; truncated: boolean }> {
  const [audit, photos, finished, moves, picks] = await Promise.all([
    db.$queryRaw<AuditRow[]>`
      SELECT id, "userId", action, "inventoryItemId" AS item, "createdAt" AS at,
             data->>'via' AS via, jsonb_exists(data, 'restoredVersionId') AS restored, data->>'auto' AS auto,
             data->>'requestId' AS request, data->>'noteId' AS note
      FROM "AuditLog"
      WHERE "organizationId" = ${orgId}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} AND "userId" IS NOT NULL
        AND action = ANY(${AUDIT_ACTIONS as unknown as string[]})
      ORDER BY "createdAt" ASC LIMIT ${MAX_ROWS}`,
    db.photoAsset.findMany({ where: { organizationId: orgId, createdAt: { gte: r.from, lt: r.to }, createdById: { not: null } }, select: { createdById: true, inventoryItemId: true, createdAt: true, deletedAt: true }, take: MAX_ROWS }),
    db.inventoryStatusEvent.findMany({ where: { organizationId: orgId, dimension: "PHOTO", toStatus: "COMPLETED", userId: { not: null }, createdAt: { gte: r.from, lt: r.to } }, select: { userId: true, inventoryItemId: true, createdAt: true }, take: MAX_ROWS }),
    db.inventoryLocationMovement.findMany({ where: { organizationId: orgId, userId: { not: null }, kind: { in: ["STORE", "TRANSFER", "MANUAL"] }, occurredAt: { gte: r.from, lt: r.to } }, select: { userId: true, inventoryItemId: true, occurredAt: true, kind: true }, take: MAX_ROWS }),
    db.pickTask.findMany({
      where: { organizationId: orgId, OR: [{ pickedAt: { gte: r.from, lt: r.to } }, { packedAt: { gte: r.from, lt: r.to } }, { shippedAt: { gte: r.from, lt: r.to } }] },
      select: { inventoryItemId: true, pickedAt: true, pickedById: true, packedAt: true, packedById: true, shippedAt: true, shippedById: true },
      take: MAX_ROWS,
    }),
  ]);
  const ev: Ev[] = [];
  const inR = (d: Date | null) => !!d && d >= r.from && d < r.to;

  // approvals: the first approval of a book (ever) is apart from the later ones
  const approvalRows = audit.filter((a) => a.action === "item_review.approved" || a.action === "item_review.reapproved");
  const approvedItems = [...new Set(approvalRows.map((a) => a.item).filter((x): x is string => !!x))];
  const before = approvedItems.length
    ? await db.$queryRaw<{ item: string }[]>`SELECT DISTINCT "inventoryItemId" AS item FROM "AuditLog" WHERE "organizationId" = ${orgId}::uuid AND "createdAt" < ${r.from} AND action IN ('item_review.approved','item_review.reapproved','item_review.approved_by_consignor') AND "inventoryItemId" = ANY(${approvedItems}::uuid[])`
    : [];
  const seen = new Set(before.map((b) => b.item));

  for (const a of audit) {
    if (!a.userId) continue;
    const base = { userId: a.userId, itemId: a.item, at: a.at };
    switch (a.action) {
      case "inventory.created":
        ev.push({ ...base, metric: "received" });
        break;
      case "inventory.updated":
        // a person's own edit: never a consignor's, never an AI addition, never a restore (that has its own entry)
        if ((a.via ?? "manual") === "manual" && !a.restored) ev.push({ ...base, metric: "edited", note: "שמירה" });
        break;
      case "item_review.started":
        // the review that began by itself when a person started editing is the edit, not a separate review
        if (a.auto !== "true") ev.push({ ...base, metric: "reviewed" });
        break;
      case "item_review.approved":
      case "item_review.reapproved": {
        const repeat = a.action === "item_review.reapproved" || (!!a.item && seen.has(a.item));
        if (a.item) seen.add(a.item);
        ev.push({ ...base, metric: "approved", repeat, note: repeat ? "אישור חוזר" : "אישור ראשון" });
        break;
      }
      case "consignor_change.approved":
      case "consignor_change.partially_approved":
      case "consignor_change.rejected":
        ev.push({ ...base, metric: "consignor_fixes", key: a.request ?? a.id, note: a.action === "consignor_change.rejected" ? "דחייה" : a.action === "consignor_change.approved" ? "אישור" : "אישור חלקי" });
        break;
      case "review_note.verified":
      case "review_note.not_verified":
        ev.push({ ...base, metric: "notes", key: a.note ?? a.id, note: a.action === "review_note.verified" ? "נבדקה ואומתה" : "נבדקה ולא אומתה" });
        break;
    }
  }
  for (const p of photos) {
    ev.push({ metric: "photos", userId: p.createdById!, itemId: p.inventoryItemId, at: p.createdAt, cancelled: !!p.deletedAt });
    ev.push({ metric: "photographed", userId: p.createdById!, itemId: p.inventoryItemId, at: p.createdAt, cancelled: !!p.deletedAt });
  }
  for (const f of finished) ev.push({ metric: "photo_finished", userId: f.userId!, itemId: f.inventoryItemId, at: f.createdAt });
  for (const m of moves) ev.push({ metric: m.kind === "STORE" ? "stored" : "transferred", userId: m.userId!, itemId: m.inventoryItemId, at: m.occurredAt });
  for (const t of picks) {
    if (t.pickedById && inR(t.pickedAt)) ev.push({ metric: "picked", userId: t.pickedById, itemId: t.inventoryItemId, at: t.pickedAt! });
    if (t.packedById && inR(t.packedAt)) ev.push({ metric: "packed_shipped", userId: t.packedById, itemId: t.inventoryItemId, at: t.packedAt!, note: "אריזה" });
    if (t.shippedById && inR(t.shippedAt)) ev.push({ metric: "packed_shipped", userId: t.shippedById, itemId: t.inventoryItemId, at: t.shippedAt!, note: "משלוח" });
  }
  const truncated = audit.length >= MAX_ROWS || photos.length >= MAX_ROWS || picks.length >= MAX_ROWS || moves.length >= MAX_ROWS;
  return { events: ev, truncated };
}

export interface Cell {
  /** distinct books (or photos, for the photos metric) */
  books: number;
  /** operations: every save / approval / movement */
  ops: number;
  /** of the operations: later approvals of an already approved book */
  repeat: number;
  /** of the operations: later cancelled (photos in the recycle bin) */
  cancelled: number;
}
const emptyCell = (): Cell => ({ books: 0, ops: 0, repeat: 0, cancelled: 0 });

/** counts one set of events: events with the same `key` are one operation; books are distinct books (distinct photos for "photos") */
export function tally(list: Ev[]): Cell {
  const c = emptyCell();
  const keys = new Set<string>();
  const books = new Set<string>();
  let photoN = 0;
  for (const e of list) {
    if (e.key) {
      if (keys.has(e.key)) continue;
      keys.add(e.key);
    }
    c.ops++;
    if (e.repeat) c.repeat++;
    if (e.cancelled) c.cancelled++;
    if (e.metric === "photos") photoN++;
    else if (e.itemId) books.add(e.itemId);
  }
  c.books = list[0]?.metric === "photos" ? photoN : books.size;
  return c;
}

export interface UserRow {
  id: string;
  name: string;
  role: string;
  /** every operation of this person in the period (all metrics) */
  totalOps: number;
  cells: Partial<Record<MetricId, Cell>>;
  /** the metrics normal for the role, then any other they did */
  shown: MetricId[];
}

export interface ProductivityReport {
  range: { from: string; to: string; fromDate: string; toDate: string; days: number };
  previous: { fromDate: string; toDate: string } | null;
  filter: ProductivityFilter;
  users: UserRow[];
  previousUsers: Record<string, Partial<Record<MetricId, Cell>>> | null;
  /** all workers together, per metric (the summary) */
  totals: Partial<Record<MetricId, Cell>>;
  previousTotals: Partial<Record<MetricId, Cell>> | null;
  /** operations per Israeli day, for the chart (and the previous period, day by day) */
  chart: { date: string; ops: number; previousOps: number | null }[];
  /** the date a metric's data begins (null = no data at all): a figure for an earlier day is "not available", not zero */
  coverage: Partial<Record<MetricId, string | null>>;
  /** metrics whose data starts after the period begins */
  partial: Partial<Record<MetricId, string>>;
  unavailable: MetricId[];
  system: { aiRequested: number; aiAuto: number; aiCompleted: number; aiFailed: number };
  consignors: { id: string; name: string; submitted: number; approvedFinal: number; cancelled: number }[];
  filters: { users: { id: string; name: string; role: string }[] };
  truncated: boolean;
}

async function coverageOf(orgId: string): Promise<Partial<Record<MetricId, string | null>>> {
  const [aud, photo, finished, move, pick] = await Promise.all([
    db.$queryRaw<{ action: string; first: Date }[]>`SELECT action, MIN("createdAt") AS first FROM "AuditLog" WHERE "organizationId" = ${orgId}::uuid AND action = ANY(${AUDIT_ACTIONS as unknown as string[]}) GROUP BY action`,
    db.photoAsset.aggregate({ where: { organizationId: orgId, createdById: { not: null } }, _min: { createdAt: true } }),
    db.inventoryStatusEvent.aggregate({ where: { organizationId: orgId, dimension: "PHOTO", toStatus: "COMPLETED", userId: { not: null } }, _min: { createdAt: true } }),
    db.inventoryLocationMovement.aggregate({ where: { organizationId: orgId, userId: { not: null } }, _min: { occurredAt: true } }),
    db.pickTask.aggregate({ where: { organizationId: orgId }, _min: { pickedAt: true, packedAt: true } }),
  ]);
  const a = new Map(aud.map((x) => [x.action, x.first]));
  const earliest = (...ds: (Date | null | undefined)[]) => ds.filter((d): d is Date => !!d).sort((x, y) => x.getTime() - y.getTime())[0] ?? null;
  const day = (d: Date | null) => (d ? israelDate(d) : null);
  return {
    received: day(a.get("inventory.created") ?? null),
    // an edit is recorded from the day edits began to be logged with their origin
    edited: day(a.get("inventory.updated") ?? null),
    reviewed: day(a.get("item_review.started") ?? null),
    approved: day(earliest(a.get("item_review.approved"), a.get("item_review.reapproved"))),
    consignor_fixes: day(earliest(a.get("consignor_change.approved"), a.get("consignor_change.partially_approved"), a.get("consignor_change.rejected"))),
    notes: day(earliest(a.get("review_note.verified"), a.get("review_note.not_verified"))),
    photos: day(photo._min.createdAt),
    photographed: day(photo._min.createdAt),
    photo_finished: day(finished._min.createdAt),
    stored: day(move._min.occurredAt),
    transferred: day(move._min.occurredAt),
    picked: day(pick._min.pickedAt),
    packed_shipped: day(earliest(pick._min.packedAt, pick._min.pickedAt)),
  };
}

function byMetric(list: Ev[]) {
  const m = new Map<MetricId, Ev[]>();
  for (const e of list) (m.get(e.metric) ?? m.set(e.metric, []).get(e.metric)!).push(e);
  return m;
}

function cellsOf(list: Ev[]): Partial<Record<MetricId, Cell>> {
  const out: Partial<Record<MetricId, Cell>> = {};
  for (const [id, evs] of byMetric(list)) out[id] = tally(evs);
  return out;
}

export async function productivityReport(user: UserPrincipal, f: ProductivityFilter, now = new Date()): Promise<ProductivityReport> {
  assertAdmin(user);
  const r = resolveRange(f, now);
  const prev = f.compare ? previousRange(r) : null;
  const [{ events, truncated }, prevLoad, staff, consignorUsers, coverage] = await Promise.all([
    loadEvents(user.organizationId, r),
    prev ? loadEvents(user.organizationId, prev) : Promise.resolve(null),
    db.user.findMany({ where: { organizationId: user.organizationId, role: { not: "CONSIGNOR" } }, select: { id: true, name: true, role: true, status: true }, orderBy: { name: "asc" } }),
    db.user.findMany({ where: { organizationId: user.organizationId, role: "CONSIGNOR" }, select: { id: true, name: true, consignorId: true, consignor: { select: { name: true } } } }),
    coverageOf(user.organizationId),
  ]);

  const staffIds = new Set(staff.map((u) => u.id));
  // only employees (a consignor's account never appears among them); optionally narrowed by the filters
  const wantsUser = (id: string) => staffIds.has(id) && (!f.userId || f.userId === id) && (!f.role || staff.find((u) => u.id === id)?.role === f.role);
  const keep = (e: Ev) => wantsUser(e.userId) && (!f.metric || e.metric === f.metric);
  const mine = events.filter(keep);
  const prevMine = prevLoad ? prevLoad.events.filter(keep) : null;

  const users: UserRow[] = [];
  const perUser = new Map<string, Ev[]>();
  for (const e of mine) (perUser.get(e.userId) ?? perUser.set(e.userId, []).get(e.userId)!).push(e);
  for (const u of staff) {
    if (f.userId && f.userId !== u.id) continue;
    if (f.role && f.role !== u.role) continue;
    const list = perUser.get(u.id) ?? [];
    // a disabled account with nothing in the period is not a row
    if (u.status !== "ACTIVE" && !list.length) continue;
    const cells = cellsOf(list);
    const normal = METRICS.filter((m) => (m.roles as string[]).includes(u.role) && (!f.metric || m.id === f.metric)).map((m) => m.id);
    const extra = (Object.keys(cells) as MetricId[]).filter((id) => !normal.includes(id));
    users.push({ id: u.id, name: u.name, role: u.role, totalOps: list.length, cells, shown: [...normal, ...extra] });
  }
  users.sort((a, b) => b.totalOps - a.totalOps || a.name.localeCompare(b.name, "he"));

  const prevPerUser: Record<string, Partial<Record<MetricId, Cell>>> | null = prevMine ? {} : null;
  if (prevMine && prevPerUser) {
    const m = new Map<string, Ev[]>();
    for (const e of prevMine) (m.get(e.userId) ?? m.set(e.userId, []).get(e.userId)!).push(e);
    for (const [id, list] of m) prevPerUser[id] = cellsOf(list);
  }

  // the chart: operations per Israeli day (the previous period lined up day by day)
  const dayIndex = (d: Date) => israelDate(d);
  const days = daysOf(r);
  const opsByDay = new Map<string, number>();
  for (const e of mine) opsByDay.set(dayIndex(e.at), (opsByDay.get(dayIndex(e.at)) ?? 0) + 1);
  const prevDays = prev ? daysOf(prev) : null;
  const prevByDay = new Map<string, number>();
  if (prevMine) for (const e of prevMine) prevByDay.set(dayIndex(e.at), (prevByDay.get(dayIndex(e.at)) ?? 0) + 1);
  const chart = days.map((date, i) => ({ date, ops: opsByDay.get(date) ?? 0, previousOps: prevDays ? (prevByDay.get(prevDays[i] ?? "") ?? 0) : null }));

  // availability: honest about periods that start before the data does
  const partial: Partial<Record<MetricId, string>> = {};
  const unavailable: MetricId[] = [];
  for (const m of METRICS) {
    const first = coverage[m.id];
    if (!first) unavailable.push(m.id);
    else if (first > r.fromDate) partial[m.id] = first;
  }

  // AI and consignors: separate from the employees
  const ai = await db.$queryRaw<{ action: string; auto: string | null; n: number }[]>`
    SELECT action, data->>'auto' AS auto, COUNT(*)::int AS n FROM "AuditLog"
    WHERE "organizationId" = ${user.organizationId}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} AND action IN ('ai.requested','ai.completed','ai.failed')
    GROUP BY action, data->>'auto'`;
  const sumAi = (action: string, auto?: boolean) => ai.filter((x) => x.action === action && (auto === undefined || (x.auto === "true") === auto)).reduce((s, x) => s + x.n, 0);
  const consignorActs = consignorUsers.length
    ? await db.$queryRaw<{ userId: string; action: string; n: number }[]>`
        SELECT "userId", action, COUNT(*)::int AS n FROM "AuditLog"
        WHERE "organizationId" = ${user.organizationId}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} AND "userId" = ANY(${consignorUsers.map((c) => c.id)}::uuid[])
          AND action IN ('consignor_change.submitted','consignor_change.cancelled','item_review.approved_by_consignor') GROUP BY "userId", action`
    : [];
  const consignors = consignorUsers
    .map((c) => {
      const n = (a: string) => consignorActs.find((x) => x.userId === c.id && x.action === a)?.n ?? 0;
      return { id: c.id, name: `${c.name}${c.consignor?.name && c.consignor.name !== c.name ? ` (${c.consignor.name})` : ""}`, submitted: n("consignor_change.submitted"), approvedFinal: n("item_review.approved_by_consignor"), cancelled: n("consignor_change.cancelled") };
    })
    .filter((c) => c.submitted || c.approvedFinal || c.cancelled);

  return {
    range: { from: r.from.toISOString(), to: r.to.toISOString(), fromDate: r.fromDate, toDate: r.toDate, days: r.days },
    previous: prev ? { fromDate: prev.fromDate, toDate: prev.toDate } : null,
    filter: f,
    users,
    previousUsers: prevPerUser,
    totals: cellsOf(mine),
    previousTotals: prevMine ? cellsOf(prevMine) : null,
    chart,
    coverage,
    partial,
    unavailable,
    system: { aiRequested: sumAi("ai.requested"), aiAuto: sumAi("ai.requested", true), aiCompleted: sumAi("ai.completed"), aiFailed: sumAi("ai.failed") },
    consignors,
    filters: { users: staff.map((u) => ({ id: u.id, name: u.name, role: u.role })) },
    truncated: truncated || !!prevLoad?.truncated,
  };
}

/** The books and operations behind one figure (the click on a metric): newest first. */
export async function productivityDetails(user: UserPrincipal, f: ProductivityFilter, metric: MetricId, userId: string | null, now = new Date()) {
  assertAdmin(user);
  if (!metricDef(metric)) return { rows: [], total: 0 };
  const r = resolveRange(f, now);
  const { events } = await loadEvents(user.organizationId, r);
  const list = events.filter((e) => e.metric === metric && (!userId || e.userId === userId));
  const items = await db.inventoryItem.findMany({ where: { id: { in: [...new Set(list.map((e) => e.itemId).filter((x): x is string => !!x))].slice(0, 2000) } }, select: { id: true, inventoryNumber: true, title: true } });
  const byId = new Map(items.map((i) => [i.id, i]));
  const names = new Map((await db.user.findMany({ where: { id: { in: [...new Set(list.map((e) => e.userId))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const seen = new Set<string>();
  const rows = list
    .filter((e) => (e.key ? (seen.has(e.key) ? false : !!seen.add(e.key)) : true))
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, 500)
    .map((e) => ({
      at: e.at.toISOString(),
      user: names.get(e.userId) ?? "—",
      itemId: e.itemId,
      inventoryNumber: e.itemId ? (byId.get(e.itemId)?.inventoryNumber ?? null) : null,
      title: e.itemId ? (byId.get(e.itemId)?.title ?? null) : null,
      note: [e.note, e.repeat && !e.note?.includes("חוזר") ? "אישור חוזר" : null, e.cancelled ? "בוטל / נמחק אחר כך" : null].filter(Boolean).join(" · ") || null,
    }));
  return { rows, total: tally(list).ops };
}
