import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { asJson } from "../json";
import { AI_WRITABLE, type AiWritable } from "../ai/mapper";
import { boldSegments, formatToStore, ITEM_FORMAT_FIELDS, readTextFormat, sameSegments, type Segment } from "@/lib/rich-text";
import { formattedDescription } from "./ai-rewrite";
import { MERGE_MS, type VersionSource, type VersionValues } from "./item-versions-store";

/*
 * Approvals made before "גרסאות הספר" existed have no saved version. They are rebuilt here from what was recorded:
 *
 *   - the activity log: every person's edit ("inventory.updated" holds the new values), AI undo, undo of an addition,
 *     each approval with the details version it approved;
 *   - the AI runs: every run keeps ALL AI-writable values (and the formatting) just before it wrote (its snapshot =
 *     a checkpoint), and the values it wrote; an addition keeps the formatting before it and its operations, from which
 *     the formatting after it is computed exactly as it was then.
 *
 * Replaying the log forward gives the values at each approval. Every checkpoint (and, at the end, the book itself) is
 * compared with the replayed values: a field that does not match means something was not recorded, and every approval
 * since the field's previous checkpoint is NOT rebuilt (never guessed). A value not known going forward (the first
 * values of a book, entered on creation) is taken from the next checkpoint when nothing changed the field in between.
 * The formatting is kept only when it is known exactly; otherwise the version says so (formatKnown = false).
 */

interface Ev {
  id: string;
  createdAt: Date;
  action: string;
  userId: string | null;
  data: unknown;
}
interface RunRec {
  id: string;
  baseValues?: unknown;
  snapshot: unknown;
  applied: unknown;
  result: unknown;
}
type Values = Partial<Record<AiWritable, string | null>>;
type Fmt = { known: true; value: unknown } | { known: false };

export interface RebuiltVersion {
  auditId: string;
  kind: "EDIT" | "APPROVED";
  source: VersionSource | null;
  meta: Record<string, unknown> | null;
  at: Date;
  userId: string | null;
  detailsVersion: number;
  values: VersionValues;
  textFormat: unknown;
  formatKnown: boolean;
}
export interface RebuildReport {
  versions: RebuiltVersion[];
  skipped: { at: Date; reason: string }[];
  mismatches: { at: Date; field: string; where: string }[];
}

const APPROVALS = new Set(["item_review.approved", "item_review.reapproved"]);
const eq = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
const descOf = (raw: unknown): Segment[] | null => readTextFormat(raw ?? null, ITEM_FORMAT_FIELDS).catalogDescription ?? null;
const withDesc = (raw: unknown, segs: Segment[] | null | undefined) => {
  const out = readTextFormat(raw ?? null, ITEM_FORMAT_FIELDS);
  if (segs) out.catalogDescription = segs;
  else delete out.catalogDescription;
  return Object.keys(out).length ? out : null;
};
/** same description formatting (segment boundaries and key order do not matter) */
export function sameDescriptionFormat(a: unknown, b: unknown) {
  const x = descOf(a);
  const y = descOf(b);
  return !x?.length || !y?.length ? !x?.length && !y?.length : sameSegments(x, y);
}
const obj = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});

/** What one log entry does to the values: the checkpoint it carries (before it wrote) and the fields it sets. */
interface Step {
  /** values known to hold just before this entry (a run's snapshot, an undo's replaced values) */
  checkpoint?: Values;
  /**
   * values recorded at about this moment that may be slightly stale (an addition reads the book when it starts; an
   * analysis records the values when its worker starts): they only fill what is not known, they never contradict
   */
  fill?: Values;
  /** formatting recorded with `fill`: used only while the formatting is not known */
  fillFormat?: unknown;
  /** formatting known to hold just before this entry */
  checkpointFormat?: Fmt;
  /** values this entry writes (undefined value = written but not known) */
  sets?: Values;
  /** the formatting after this entry: a new known value, unknown, or untouched (undefined) */
  format?: Fmt;
  approval?: { detailsVersion: number };
}

function stepOf(ev: Ev, runs: Map<string, RunRec>, state: { values: Values; pendingRewriteFormat: Fmt | null }): Step {
  const d = obj(ev.data);
  const run = typeof d.runId === "string" ? runs.get(d.runId) : undefined;
  switch (ev.action) {
    case "inventory.created": {
      const sets: Values = {};
      for (const f of AI_WRITABLE) if (f in d) sets[f] = (d[f] as string | null) ?? null;
      return { sets };
    }
    case "inventory.updated": {
      const sets: Values = {};
      for (const f of AI_WRITABLE) if (f in d) sets[f] = (d[f] as string | null) ?? null;
      let format: Fmt | undefined;
      if ("textFormat" in d) {
        // "true" = formatting given with the save: known only when it is the one an AI addition just computed
        format = d.textFormat === null ? { known: true, value: null } : (state.pendingRewriteFormat ?? { known: false });
      } else if ("catalogDescription" in sets) {
        const before = state.values.catalogDescription;
        // a changed description without formatting drops the description's formatting (nextItemTextFormat)
        if (before === undefined) format = { known: false };
        else if (!eq(before, sets.catalogDescription)) format = { known: true, value: null };
      }
      state.pendingRewriteFormat = null;
      return { sets, format };
    }
    case "ai.completed":
    case "ai.applied": {
      const snap = obj(run?.snapshot);
      const applied = obj(run?.applied);
      // a re-analysis kept for comparison wrote nothing (its result is applied later, as "ai.applied")
      if (!run || !run.applied || !snap.values || (ev.action === "ai.completed" && applied.appliedFrom)) return {};
      const written = obj(applied.written) as Values;
      const checkpointFormat: Fmt = "textFormat" in snap ? { known: true, value: snap.textFormat ?? null } : { known: false };
      let format: Fmt | undefined;
      if (typeof written.catalogDescription === "string") {
        const phrases = (obj(obj(run.result).catalog).boldPhrases as string[] | undefined) ?? [];
        format = checkpointFormat.known ? { known: true, value: withDesc(checkpointFormat.value, boldSegments(written.catalogDescription, phrases).segments) } : { known: false };
      }
      return { checkpoint: snap.values as Values, checkpointFormat, sets: written, format };
    }
    case "ai.rewrite_applied": {
      const snap = obj(run?.snapshot);
      const fields = obj(obj(run?.applied).fields) as Values;
      if (!run || !snap.values) return {};
      const checkpointFormat: Fmt = "textFormat" in snap ? { known: true, value: snap.textFormat ?? null } : { known: false };
      let format: Fmt | undefined;
      if (typeof fields.catalogDescription === "string") {
        const before = (snap.values as Values).catalogDescription ?? null;
        const ops = (obj(run.result).ops as Parameters<typeof formattedDescription>[2] | undefined) ?? [];
        format = checkpointFormat.known
          ? { known: true, value: withDesc(checkpointFormat.value, formatToStore(formattedDescription({ catalogDescription: before, textFormat: checkpointFormat.value as Prisma.JsonValue }, fields.catalogDescription, ops), fields.catalogDescription)) }
          : { known: false };
        // the save that follows ("inventory.updated" with the values, formatting "true") carries exactly this formatting:
        // the change itself is that save (one version, "הוספת מידע ב-AI")
        state.pendingRewriteFormat = format;
      }
      return { fill: snap.values as Values, ...("textFormat" in snap ? { fillFormat: snap.textFormat ?? null } : {}) };
    }
    case "ai.restored": {
      const snap = obj(run?.snapshot);
      const fields = (d.fields as AiWritable[] | undefined) ?? [];
      const snapValues = obj(snap.values) as Values;
      const sets: Values = {};
      for (const f of fields) sets[f] = f === "title" ? (snapValues.title ?? state.values.title) : (snapValues[f] ?? null);
      const format: Fmt | undefined = fields.includes("catalogDescription") && "textFormat" in snap ? { known: true, value: snap.textFormat ?? null } : undefined;
      return { checkpoint: obj(d.replacedValues) as Values, sets, format };
    }
    case "run.started":
      return run?.baseValues && typeof run.baseValues === "object" ? { fill: run.baseValues as Values } : {};
    case "ai.rewrite_undone": {
      // the undo itself is saved through updateItem: its "inventory.updated" entry carries the values; only the formatting is known here
      const snap = obj(run?.snapshot);
      const fields = (d.fields as string[] | undefined) ?? [];
      if (!fields.includes("catalogDescription")) return {};
      const old = descOf(snap.textFormat);
      return { format: { known: true, value: old ? { catalogDescription: old } : null } };
    }
    default:
      if (APPROVALS.has(ev.action)) return { approval: { detailsVersion: typeof d.detailsVersion === "number" ? d.detailsVersion : -1 } };
      return {};
  }
}

/** One saved state to rebuild: after a change (EDIT) or at an approval (APPROVED). */
interface Point {
  idx: number;
  ev: Ev;
  kind: "EDIT" | "APPROVED";
  source: VersionSource | null;
  meta: Record<string, unknown> | null;
  values: Values;
  format: Fmt;
  detailsVersion: number;
}

/** What a logged save was (the version's label). */
function editSource(ev: Ev, prev: Ev | undefined): { source: VersionSource; meta: Record<string, unknown> | null } {
  const d = obj(ev.data);
  if (typeof d.restoredVersionId === "string") return { source: "restore", meta: { versionId: d.restoredVersionId, kind: d.restoredVersionKind ?? null, at: d.restoredVersionAt ?? null } };
  if (typeof d.restoredApprovedVersion === "number") return { source: "restore", meta: { kind: "APPROVED", at: d.restoredApprovalAt ?? null } };
  if (prev?.action === "ai.rewrite_undone") return { source: "rewrite_undo", meta: { runId: obj(prev.data).runId ?? null } };
  if (d.via === "ai") return { source: "ai_addition", meta: null };
  if (d.via === "consignor") return { source: "consignor", meta: null };
  return { source: "manual", meta: null };
}

/**
 * Pure: the history of one book (every change and every approval) rebuilt from its log, its runs and its current values.
 * Consecutive manual saves of one person within MERGE_MS are one version, as they are when saved live.
 */
export function rebuildFromLog(current: { values: VersionValues; textFormat: unknown }, events: Ev[], runList: RunRec[]): RebuildReport {
  const runs = new Map(runList.map((r) => [r.id, r]));
  const state = { values: {} as Values, pendingRewriteFormat: null as Fmt | null };
  let format: Fmt = { known: false };
  const steps: Step[] = [];
  const report: RebuildReport = { versions: [], skipped: [], mismatches: [] };
  const points: Point[] = [];
  /** index of the step where each field was last confirmed (checkpoint) */
  const lastCheck: Partial<Record<AiWritable, number>> = {};
  const tainted = new Set<Point>();
  /** points whose formatting may be wrong (a later formatting checkpoint disagreed) */
  const formatTainted = new Set<Point>();
  let lastFormatCheck = -1;
  const confirmFormat = (idx: number, value: unknown, where: string, at: Date) => {
    if (format.known && !sameDescriptionFormat(format.value, value)) {
      report.mismatches.push({ at, field: "textFormat", where });
      for (const p of points) if (p.idx > lastFormatCheck) formatTainted.add(p);
    }
    format = { known: true, value };
    lastFormatCheck = idx;
  };
  const confirm = (idx: number, values: Values, where: string, at: Date) => {
    for (const f of AI_WRITABLE) {
      if (!(f in values)) continue;
      const known = state.values[f];
      if (known !== undefined && !eq(known, values[f])) {
        report.mismatches.push({ at, field: f, where });
        // every state since this field was last confirmed may hold a wrong value: not rebuilt (never guessed)
        for (const p of points) if (p.idx > (lastCheck[f] ?? -1)) tainted.add(p);
      }
      state.values[f] = values[f] ?? null;
      lastCheck[f] = idx;
    }
  };

  events.forEach((ev, idx) => {
    const step = stepOf(ev, runs, state);
    steps.push(step);
    if (step.checkpoint) confirm(idx, step.checkpoint, ev.action, ev.createdAt);
    if (step.fill) for (const [f, v] of Object.entries(step.fill) as [AiWritable, string | null][]) if ((AI_WRITABLE as readonly string[]).includes(f) && state.values[f] === undefined) state.values[f] = v ?? null;
    if (step.fillFormat !== undefined && !format.known) format = { known: true, value: step.fillFormat };
    if (step.checkpointFormat?.known) confirmFormat(idx, step.checkpointFormat.value, ev.action, ev.createdAt);
    const before = { ...state.values };
    const formatBefore = format;
    if (step.sets) for (const [f, v] of Object.entries(step.sets) as [AiWritable, string | null][]) state.values[f] = v;
    if (step.format) format = step.format;

    if (step.approval) {
      points.push({ idx, ev, kind: "APPROVED", source: null, meta: null, values: { ...state.values }, format, detailsVersion: step.approval.detailsVersion });
      return;
    }
    // a change of the details: which kind, and did anything actually change
    let edit: { source: VersionSource; meta: Record<string, unknown> | null } | null = null;
    if (ev.action === "inventory.created") edit = { source: "created", meta: null };
    else if (ev.action === "inventory.updated") edit = editSource(ev, events[idx - 1]);
    else if (ev.action === "ai.completed" || ev.action === "ai.applied") edit = { source: ev.action === "ai.completed" ? "ai_analysis" : "ai_apply", meta: { runId: obj(ev.data).runId ?? null } };
    else if (ev.action === "ai.restored") edit = { source: "ai_undo", meta: { runId: obj(ev.data).runId ?? null } };
    if (!edit) return;
    const valuesChanged = AI_WRITABLE.some((f) => before[f] !== state.values[f]);
    const formatChanged = step.format !== undefined && !(formatBefore.known && format.known && sameDescriptionFormat(formatBefore.value, format.value));
    if (edit.source !== "created" && !valuesChanged && !formatChanged) return;
    const last = points.at(-1);
    const point: Point = { idx, ev, kind: "EDIT", source: edit.source, meta: edit.meta, values: { ...state.values }, format, detailsVersion: -1 };
    // a person's autosaves: one version (the last save of the session)
    if (edit.source === "manual" && last && last.kind === "EDIT" && last.source === "manual" && last.ev.userId === ev.userId && ev.createdAt.getTime() - last.ev.createdAt.getTime() < MERGE_MS) {
      if (tainted.has(last)) tainted.add(point);
      if (formatTainted.has(last)) formatTainted.add(point);
      points[points.length - 1] = point;
    } else points.push(point);
  });
  // the book as it is now is the last checkpoint
  confirm(events.length, current.values, "current", new Date());
  confirmFormat(events.length, current.textFormat ?? null, "current", new Date());

  for (const p of points) {
    const what = p.kind === "APPROVED" ? "אישור" : "שינוי";
    if (tainted.has(p)) {
      report.skipped.push({ at: p.ev.createdAt, reason: `${what}: יומן הפעולות אינו שלם עבור אחד השדות בתקופה זו` });
      continue;
    }
    if (p.kind === "APPROVED" && p.detailsVersion < 0) {
      report.skipped.push({ at: p.ev.createdAt, reason: "אישור: לא נרשמה גרסת הפרטים" });
      continue;
    }
    // values not known going forward: from the next checkpoint, when nothing changed the field in between
    const values = { ...p.values };
    let fmt: Fmt = formatTainted.has(p) ? { known: false } : p.format;
    const missing = new Set(AI_WRITABLE.filter((f) => values[f] === undefined));
    let fmtOpen = !fmt.known && !formatTainted.has(p);
    for (let j = p.idx + 1; j < steps.length && (missing.size || fmtOpen); j++) {
      const s = steps[j]!;
      for (const f of [...missing]) {
        const known = s.checkpoint && f in s.checkpoint ? s.checkpoint : s.fill && f in s.fill ? s.fill : null;
        if (known) {
          values[f] = known[f] ?? null;
          missing.delete(f);
        } else if (s.sets && f in s.sets) missing.delete(f); // changed before any checkpoint: stays unknown
      }
      if (fmtOpen) {
        if (s.checkpointFormat?.known) {
          fmt = s.checkpointFormat;
          fmtOpen = false;
        } else if (s.fillFormat !== undefined) {
          fmt = { known: true, value: s.fillFormat };
          fmtOpen = false;
        } else if (s.format || (s.sets && "catalogDescription" in s.sets)) fmtOpen = false;
      }
    }
    // nothing changed them up to now: the book's current values / formatting
    const later = steps.slice(p.idx + 1);
    for (const f of [...missing]) if (!later.some((s) => s.sets && f in s.sets)) values[f] = current.values[f];
    if (fmtOpen && !later.some((s) => s.format || (s.sets && "catalogDescription" in s.sets))) fmt = { known: true, value: current.textFormat ?? null };
    const unknown = AI_WRITABLE.filter((f) => values[f] === undefined);
    if (unknown.length) {
      report.skipped.push({ at: p.ev.createdAt, reason: `${what}: ערכים לא ידועים (${unknown.join(", ")})` });
      continue;
    }
    report.versions.push({
      auditId: p.ev.id,
      kind: p.kind,
      source: p.source,
      meta: p.meta,
      at: p.ev.createdAt,
      userId: p.ev.userId,
      detailsVersion: p.detailsVersion,
      values: values as VersionValues,
      textFormat: fmt.known ? (fmt.value ?? null) : null,
      formatKnown: fmt.known,
    });
  }
  return report;
}

const SKIP_ACTIONS = ["photo.%", "lot.%", "print.%", "label.%", "scan.%"];

/**
 * Rebuilds the history of one book from the log, for the time before versions were saved live. With `write`, the earlier
 * rebuilt versions of the book are replaced (they are derived data), and only states from before the first live version
 * are kept: anything saved live is never touched or duplicated.
 */
export async function rebuildItemVersions(itemId: string, opts: { write: boolean }) {
  const item = await db.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
  const events = await db.$queryRaw<Ev[]>`
    SELECT id, "createdAt", action, "userId", data FROM "AuditLog"
    WHERE "inventoryItemId" = ${itemId}::uuid AND NOT (action LIKE ANY (${SKIP_ACTIONS}::text[]))
    ORDER BY "createdAt", id`;
  const runs = await db.inventoryAnalysis.findMany({ where: { inventoryItemId: itemId }, select: { id: true, kind: true, startedAt: true, baseValues: true, snapshot: true, applied: true, result: true } });
  // every analysis recorded the values when its worker started (also a failed one): a moment the values are known
  for (const r of runs) if (r.kind === "catalog_ai" && r.startedAt && r.baseValues) events.push({ id: `run:${r.id}`, createdAt: r.startedAt, action: "run.started", userId: null, data: { runId: r.id } });
  events.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
  const current = { values: Object.fromEntries(AI_WRITABLE.map((f) => [f, (item[f] as string | null) ?? null])) as VersionValues, textFormat: item.textFormat };
  const report = rebuildFromLog(current, events, runs);
  // a report against a database not migrated yet (no versions table) only reads: nothing saved there
  const [{ ready } = { ready: false }] = await db.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('"InventoryDetailsVersion"') IS NOT NULL AS ready`;
  if (!ready && opts.write) throw new Error("the InventoryDetailsVersion table is missing: run the migration first");
  const firstLive = ready ? await db.inventoryDetailsVersion.findFirst({ where: { inventoryItemId: itemId, reconstructed: false }, orderBy: { at: "asc" }, select: { at: true } }) : null;
  const fresh = firstLive ? report.versions.filter((v) => v.at.getTime() < firstLive.at.getTime() - 1000) : report.versions;
  if (opts.write) {
    await db.$transaction([
      db.inventoryDetailsVersion.deleteMany({ where: { inventoryItemId: itemId, reconstructed: true } }),
      db.inventoryDetailsVersion.createMany({
        data: fresh.map((v) => ({
          organizationId: item.organizationId,
          inventoryItemId: itemId,
          kind: v.kind,
          source: v.source,
          meta: v.meta ? asJson(v.meta) : Prisma.DbNull,
          detailsVersion: v.detailsVersion,
          values: asJson(v.values),
          textFormat: v.textFormat === null ? Prisma.DbNull : asJson(v.textFormat),
          formatKnown: v.formatKnown,
          reconstructed: true,
          userId: v.userId,
          at: v.at,
        })),
      }),
    ]);
  }
  return { ...report, added: fresh.length, current };
}
