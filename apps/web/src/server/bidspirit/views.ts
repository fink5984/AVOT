import "server-only";
import type { ExternalLot, SyncRun, SyncRunItem } from "@prisma/client";
import { db } from "../db";
import { notFound } from "../errors";
import { canUser } from "../auth/permissions";
import type { UserPrincipal } from "../auth/principal";
import { getLotForUser } from "../services/lots";
import { autoPaused, queuedLots } from "./auto";
import { writeBlockers } from "./connection";
import { describeDiff, diffPayload, type LotDiff } from "./diff";
import type { Conflict } from "./execute";
import type { LotPayload } from "./mapper";
import { APPROVAL_TYPES, evaluate, ISSUE_TYPES, type Issue } from "./readiness";
import { catalogContext, createSaleBlockers } from "./sales";
import { ACTIVE_RUN, currentLots, LIGHT_ROW, publishedCoverLots, sentFactsOf, type CurrentLot, type LightExternalLot } from "./sync";
import type { Verification } from "./verify";
import { asCurrentLot, lightLots } from "./light-status";
import { LOT_STATE_LABEL, type LotSyncState } from "@/lib/bidspirit-labels";

/* What the screens show. Computed from the current AVOT data and the recorded synchronizations; reads only. */

export interface LotSyncView {
  lotId: string;
  lotNumber: number;
  title: string;
  books: number;
  images: number;
  state: LotSyncState;
  stateLabel: string;
  issues: Issue[];
  /** against the last verified version on the platform */
  diff: LotDiff | null;
  changes: string[];
  error: string | null;
  conflict: Conflict | null;
  externalId: string | null;
  syncedAt: string | null;
  /** of the current data: "later" is remembered against it */
  hash: string;
  postponed: boolean;
  canSync: boolean;
}

/** `light`: the row came without what the lot was sent as (the line above the catalog needs the counts only): whether it was sent is known, what it was sent as is not */
function lotView(l: CurrentLot, row: (LightExternalLot & Partial<ExternalLot>) | undefined, issues: Issue[], running: boolean, light?: { sent: boolean }): LotSyncView {
  const synced = light ? (light.sent ? ({} as LotPayload) : null) : ((row?.syncedSnapshot as LotPayload | null) ?? null);
  const diff = synced && !light ? diffPayload(synced, l.payload) : null;
  const blocking = issues.filter((i) => i.blocking);
  let state: LotSyncState;
  if (running) state = "SYNCING";
  else if (row?.status === "CONFLICT") state = "CONFLICT";
  else if (row?.status === "ERROR") state = "ERROR";
  else if (row?.status === "SYNCED" && row.syncedHash === l.hash) state = "SYNCED";
  else if (blocking.some((i) => APPROVAL_TYPES.includes(i.type))) state = "WAITING_APPROVAL";
  else if (synced) state = "CHANGED";
  else state = blocking.length ? "NOT_UPLOADED" : "READY";
  return {
    lotId: l.source.lotId,
    lotNumber: l.source.lotNumber,
    title: l.payload.title || l.source.members[0]?.title || "",
    books: l.source.members.length,
    images: l.payload.images.length,
    state,
    stateLabel: LOT_STATE_LABEL[state],
    issues,
    diff,
    changes: diff?.any ? describeDiff(diff) : [],
    error: row?.status === "ERROR" || row?.status === "CONFLICT" ? row.lastError : null,
    conflict: row?.status === "CONFLICT" ? ((row.conflict as unknown as Conflict | null) ?? null) : null,
    externalId: row?.externalId ?? null,
    syncedAt: row?.syncedAt?.toISOString() ?? null,
    hash: l.hash,
    postponed: !!row?.postponedHash && row.postponedHash === l.hash,
    canSync: !blocking.length && !running && state !== "SYNCED",
  };
}

async function userNames(ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  const users = wanted.length ? await db.user.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } }) : [];
  return new Map(users.map((u) => [u.id, u.name]));
}

function runSummary(run: SyncRun & { items: SyncRunItem[] }, names: Map<string, string>) {
  const count = (s: string[]) => run.items.filter((i) => s.includes(i.status)).length;
  return {
    id: run.id,
    kind: run.kind,
    status: run.status,
    error: run.error,
    by: run.createdById ? (names.get(run.createdById) ?? null) : null,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    lots: run.items.length,
    done: count(["DONE", "NOOP"]),
    working: count(["RUNNING"]),
    pending: count(["PENDING"]),
    failed: count(["FAILED"]),
    conflicts: count(["CONFLICT"]),
    imagesDone: run.items.reduce((n, i) => n + i.imagesDone, 0),
    imagesTotal: run.items.reduce((n, i) => n + i.imagesTotal, 0),
    summary: run.summary as Record<string, unknown> | null,
  };
}
export type RunSummary = ReturnType<typeof runSummary>;

export async function catalogOverview(user: UserPrincipal, catalogId: string, opts: { checkFiles?: boolean; light?: boolean } = {}) {
  const { catalog, connection, environment, link } = await catalogContext(user, catalogId);
  // light: the lots come from what was saved with their stamps; only a lot that changed is worked out again
  const lightSet = opts.light ? await lightLots(connection, link, user.organizationId, catalogId) : null;
  const all = lightSet ? lightSet.lots.map(asCurrentLot) : await currentLots(connection, link, user.organizationId, catalogId);
  // light: without the four large columns (what the lot was sent as, the platform's copy, the check); two facts about them are asked of the database itself
  const rows = link ? await db.externalLot.findMany({ where: { saleId: link.id }, ...(opts.light ? { omit: LIGHT_ROW } : {}) }) : [];
  const sentFacts = opts.light && link ? await sentFactsOf(link.id) : null;
  const issues = lightSet ? lightSet.lots.flatMap((l) => l.issues) : await evaluate(all, all, { publishedCover: sentFacts ? sentFacts.cover : publishedCoverLots(rows) }, { checkFiles: opts.checkFiles });
  const runs = link ? await db.syncRun.findMany({ where: { saleId: link.id }, orderBy: { createdAt: "desc" }, take: 15, include: { items: true } }) : [];
  const active = runs.find((r) => ACTIVE_RUN.includes(r.status)) ?? null;
  const running = new Set(active && active.status !== "NEEDS_ATTENTION" ? active.items.filter((i) => i.status === "PENDING" || i.status === "RUNNING").map((i) => i.lotId) : []);
  const rowOf = new Map(rows.map((r) => [r.lotId, r]));
  const queued =
    link && connection && active?.status !== "NEEDS_ATTENTION"
      ? await queuedLots({ ...link, connection, catalog }, all.map((l) => ({ lotId: l.source.lotId, hash: l.hash, row: rowOf.get(l.source.lotId), blocked: issues.some((i) => i.lotId === l.source.lotId && i.blocking) })))
      : new Set<string>();
  const lots = all.map((l) => lotView(l, rowOf.get(l.source.lotId), issues.filter((i) => i.lotId === l.source.lotId), running.has(l.source.lotId) || queued.has(l.source.lotId), sentFacts ? { sent: sentFacts.sent.has(l.source.lotId) } : undefined));
  const names = await userNames(runs.map((r) => r.createdById));
  const inCatalog = new Set(all.map((l) => l.source.lotId));
  const count = (states: LotSyncState[]) => lots.filter((l) => states.includes(l.state)).length;
  return {
    catalog: { id: catalog.id, number: catalog.number, name: catalog.name, saleDate: catalog.saleDate?.toISOString().slice(0, 10) ?? null, houseId: catalog.auctionHouseId, houseName: catalog.auctionHouse.name },
    connection: connection
      ? { mode: connection.mode, status: connection.status, statusMessage: connection.statusMessage, host: connection.mode === "MOCK" ? "סימולציה מקומית" : (environment ?? "") }
      : null,
    blockers: writeBlockers(connection),
    queued: queued.size,
    createBlockers: createSaleBlockers(connection),
    link: link
      ? {
          externalId: link.externalId,
          number: link.externalNumber,
          name: link.name,
          currency: link.currency,
          currencyDeclared: link.currencyDeclared,
          linkedAt: link.linkedAt.toISOString(),
          createdHere: link.createdHere,
          autoSync: link.autoSync,
          autoPaused: link.autoSync && connection ? autoPaused(connection, catalog) : null,
          firstSyncCompletedAt: link.firstSyncCompletedAt?.toISOString() ?? null,
          lastCheckedAt: link.lastCheckedAt?.toISOString() ?? null,
        }
      : null,
    lots,
    counts: {
      total: lots.length,
      synced: count(["SYNCED"]),
      pending: count(["CHANGED", "READY", "SYNCING"]) + lots.filter((l) => l.state === "WAITING_APPROVAL" && l.syncedAt).length,
      changed: count(["CHANGED"]),
      failed: count(["ERROR"]),
      conflicts: count(["CONFLICT"]),
      notReady: lots.filter((l) => l.issues.some((i) => i.blocking)).length,
    },
    issueTypes: Object.entries(ISSUE_TYPES).map(([type, label]) => ({ type, label, count: issues.filter((i) => i.type === type).length })).filter((t) => t.count > 0),
    /** uploaded lots that are no longer in the AVOT catalog and are still shown on the platform (AVOT never deletes) */
    removed: rows.filter((r) => r.externalId && !r.hiddenAt && !inCatalog.has(r.lotId)).map((r) => ({ externalId: r.externalId!, number: r.externalIndex, title: (r.syncedSnapshot as LotPayload | null)?.title ?? "" })),
    activeRun: active ? runSummary(active, names) : null,
    runs: runs.map((r) => runSummary(r, names)),
    perms: { sync: canUser(user, "bidspirit.sync"), approve: canUser(user, "bidspirit.approve"), check: canUser(user, "bidspirit.check") },
  };
}
export type CatalogSyncOverview = Awaited<ReturnType<typeof catalogOverview>>;

export async function lotSyncDetail(user: UserPrincipal, lotId: string) {
  const lot = await getLotForUser(user, lotId);
  const { catalog, connection, link } = await catalogContext(user, lot.catalogId);
  if (!connection || !link) return { linked: false as const, catalogId: lot.catalogId };
  const row = await db.externalLot.findUnique({ where: { saleId_lotId: { saleId: link.id, lotId } } });
  const active = lot.assignmentStatus === "ACTIVE" && !lot.mergedIntoLotId;
  const [current] = active ? await currentLots(connection, link, user.organizationId, lot.catalogId, [lotId]) : [];
  const issues = current ? await evaluate([current], [current], { publishedCover: publishedCoverLots(row ? [row] : []) }, { checkFiles: link.autoSync }) : [];
  const running = !!(await db.syncRunItem.findFirst({ where: { lotId, status: { in: ["PENDING", "RUNNING"] }, run: { saleId: link.id, status: { in: ["QUEUED", "RUNNING"] } } }, select: { id: true } }));
  const stuck = await db.syncRun.findFirst({ where: { saleId: link.id, status: "NEEDS_ATTENTION" }, select: { id: true } });
  const queued = current && !stuck ? (await queuedLots({ ...link, connection, catalog }, [{ lotId, hash: current.hash, row: row ?? undefined, blocked: issues.some((i) => i.blocking) }])).has(lotId) : false;
  const history = row ? await db.syncRunItem.findMany({ where: { externalLotId: row.id }, include: { run: true }, orderBy: { run: { createdAt: "desc" } }, take: 15 }) : [];
  const names = await userNames([...history.map((h) => h.run.createdById), row?.originalById ?? null]);
  const original = (row?.originalSnapshot as LotPayload | null) ?? null;
  return {
    linked: true as const,
    catalogId: lot.catalogId,
    mode: connection.mode,
    initialDone: !!link.firstSyncCompletedAt || link.autoSync,
    autoSync: link.autoSync,
    queued,
    view: current ? lotView(current, row ?? undefined, issues, running || queued) : null,
    original: original ? { at: row!.originalAt!.toISOString(), by: row!.originalById ? (names.get(row!.originalById) ?? null) : null, changes: current ? describeDiff(diffPayload(original, current.payload)) : [], diff: current ? diffPayload(original, current.payload) : null } : null,
    verification: (row?.verification as unknown as Verification | null) ?? null,
    history: history.map((h) => ({
      runId: h.runId,
      at: (h.finishedAt ?? h.run.createdAt).toISOString(),
      by: h.run.createdById ? (names.get(h.run.createdById) ?? null) : null,
      status: h.status,
      action: h.action,
      changes: (h.changes as string[] | null) ?? [],
      error: h.error,
      externalId: h.externalId,
    })),
    perms: { sync: canUser(user, "bidspirit.sync"), approve: canUser(user, "bidspirit.approve") },
  };
}
export type LotSyncDetail = Awaited<ReturnType<typeof lotSyncDetail>>;

export async function runDetail(user: UserPrincipal, runId: string) {
  const run = await db.syncRun.findFirst({ where: { id: runId, organizationId: user.organizationId }, include: { items: { orderBy: { lotNumber: "asc" } }, sale: true } });
  if (!run) throw notFound("הסנכרון");
  await catalogContext(user, run.sale.catalogId);
  const names = await userNames([run.createdById]);
  return {
    ...runSummary(run, names),
    items: run.items.map((i) => ({
      lotId: i.lotId,
      lotNumber: i.lotNumber,
      title: i.title,
      status: i.status,
      action: i.action,
      attempts: i.attempts,
      nextAttemptAt: i.nextAttemptAt?.toISOString() ?? null,
      imagesDone: i.imagesDone,
      imagesTotal: i.imagesTotal,
      changes: (i.changes as string[] | null) ?? [],
      error: i.error,
      errorKind: i.errorKind,
      externalId: i.externalId,
    })),
  };
}
export type RunDetail = Awaited<ReturnType<typeof runDetail>>;
