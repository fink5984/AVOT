import "server-only";
import { z } from "zod";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import type { UserPrincipal } from "../auth/principal";
import { AI_WRITABLE, type AiWritable } from "../ai/mapper";
import { ITEM_FORMAT_FIELDS, readTextFormat, sameSegments, type Segment } from "@/lib/rich-text";
import { getItemOrThrow, updateItem } from "./inventory";
import { ensureCurrentSaved, versionValuesOf, type VersionValues } from "./item-versions-store";

/*
 * "גרסאות הספר": the whole history of a book's details - every change (whoever made it, with or without AI) and every
 * approval - each shown BEFORE anything is restored, beside the current details word by word, or in full.
 * "החזרה לגרסה זו" REPLACES the current details with the version. The current details are always a version already (or
 * are saved as one first), so the swap can be reverted the same way. A restore is a person's edit: it goes through
 * updateItem (details version, 409 on stale data, approval withdrawn / review started, an ordinary lot follows only where
 * it still holds the book's previous text, audit) and is itself a new version ("החזרת גרסה").
 */

export interface DetailsVersionView {
  id: string;
  kind: "APPROVED" | "EDIT";
  source: string | null;
  /** what happened, in words ("עריכה ידנית", "הוספת מידע ב-AI", "החזרת הגרסה מ-…") */
  label: string;
  at: string;
  userName: string | null;
  detailsVersion: number;
  values: VersionValues;
  /** the description's formatting of the version (null = none, or unknown when formatKnown is false) */
  descriptionSegs: Segment[] | null;
  formatKnown: boolean;
  reconstructed: boolean;
  /** same values (and formatting) as the book now */
  isCurrent: boolean;
  /** the book is approved now, at exactly this version */
  isCurrentApproval: boolean;
  /** fields whose value differs from the current one */
  changedFields: AiWritable[];
  /** fields this version changed compared with the version before it (what this step did) */
  stepFields: AiWritable[];
}

export interface DetailsVersionsState {
  detailsVersion: number;
  reviewStatus: string;
  current: { values: VersionValues; descriptionSegs: Segment[] | null };
  versions: DetailsVersionView[];
}

const SOURCE_LABEL: Record<string, string> = {
  created: "קליטת הספר",
  manual: "עריכה ידנית",
  ai_addition: "הוספת מידע ב-AI",
  ai_analysis: "ניתוח AI",
  ai_apply: "החלת תוצאת ניתוח AI",
  consignor: "תיקון מפקיד שאושר",
  restore: "החזרת גרסה קודמת",
  ai_undo: "ביטול ניתוח AI",
  rewrite_undo: "ביטול הוספת מידע ב-AI",
  before_restore: "הפרטים לפני החזרת גרסה",
};

const descSegs = (raw: unknown): Segment[] | null => readTextFormat(raw ?? null, ITEM_FORMAT_FIELDS).catalogDescription ?? null;
const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? null) === (b ?? null);
const sameSegs = (a: Segment[] | null, b: Segment[] | null) => (!a?.length || !b?.length ? !a?.length && !b?.length : sameSegments(a, b));
const dateHe = (d: Date) => d.toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** The formatting a restore of `v` writes: its own when known; otherwise the current one only while the text is the same. */
function targetSegs(v: { values: VersionValues; descriptionSegs: Segment[] | null; formatKnown: boolean }, current: { values: VersionValues; descriptionSegs: Segment[] | null }) {
  if (v.formatKnown) return v.descriptionSegs;
  return same(current.values.catalogDescription, v.values.catalogDescription) ? current.descriptionSegs : null;
}

function differingFields(values: VersionValues, current: VersionValues): AiWritable[] {
  // a field the version does not hold (an older record) is not part of it
  return AI_WRITABLE.filter((f) => f in values && !same(values[f], current[f]));
}

export async function listDetailsVersions(user: UserPrincipal, itemId: string): Promise<DetailsVersionsState> {
  const item = await getItemOrThrow(user.organizationId, itemId);
  const rows = await db.inventoryDetailsVersion.findMany({ where: { inventoryItemId: itemId, organizationId: user.organizationId }, orderBy: [{ at: "desc" }, { createdAt: "desc" }] });
  const userIds = new Set<string>();
  for (const r of rows) if (r.userId) userIds.add(r.userId);
  const users = userIds.size ? await db.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true } }) : [];
  const nameOf = (id: string | null | undefined) => (id ? (users.find((u) => u.id === id)?.name ?? null) : null);
  const current = { values: versionValuesOf(item), descriptionSegs: descSegs(item.textFormat) };

  const versions = rows.map((r, i): DetailsVersionView => {
    const values = r.values as unknown as VersionValues;
    const v = { values, descriptionSegs: descSegs(r.textFormat), formatKnown: r.formatKnown };
    const changedFields = differingFields(values, current.values);
    const isCurrent = !changedFields.length && sameSegs(targetSegs(v, current), current.descriptionSegs);
    const older = rows[i + 1];
    const stepFields = older ? differingFields(values, older.values as unknown as VersionValues) : [];
    const meta = (r.meta ?? {}) as { at?: string; kind?: string };
    let label = r.kind === "APPROVED" ? "אישור הפרטים" : (SOURCE_LABEL[r.source ?? ""] ?? "שינוי בפרטים");
    if (r.source === "restore" && meta.at) label = `החזרת ה${meta.kind === "APPROVED" ? "גרסה המאושרת" : "גרסה"} מ-${dateHe(new Date(meta.at))}`;
    return {
      id: r.id,
      kind: r.kind as DetailsVersionView["kind"],
      source: r.source,
      label,
      at: r.at.toISOString(),
      userName: nameOf(r.userId),
      detailsVersion: r.detailsVersion,
      values,
      descriptionSegs: v.descriptionSegs,
      formatKnown: r.formatKnown,
      reconstructed: r.reconstructed,
      isCurrent,
      isCurrentApproval: r.kind === "APPROVED" && isCurrent && item.reviewStatus === "APPROVED" && item.approvedVersion === r.detailsVersion,
      changedFields,
      stepFields,
    };
  });
  return { detailsVersion: item.detailsVersion, reviewStatus: item.reviewStatus, current, versions };
}

export const restoreVersionSchema = z.object({
  /** the details version the person compared against: a newer state is never replaced unseen */
  detailsVersion: z.number().int().min(0),
});

/** "החזרה לגרסה זו": the version replaces the current details; the current details stay a version. */
export async function restoreDetailsVersion(user: UserPrincipal, itemId: string, versionId: string, input: z.infer<typeof restoreVersionSchema>) {
  const version = await db.inventoryDetailsVersion.findFirst({ where: { id: versionId, inventoryItemId: itemId, organizationId: user.organizationId } });
  if (!version) throw notFound("הגרסה");
  const item = await getItemOrThrow(user.organizationId, itemId);
  if (item.detailsVersion !== input.detailsVersion) {
    throw new AppError("CONFLICT", "פרטי הספר השתנו מאז שנפתחה ההשוואה. רעננו ובדקו שוב לפני ההחזרה.", { detailsVersion: item.detailsVersion, code: "STALE_DETAILS" });
  }
  if (item.aiStatus === "QUEUED" || item.aiStatus === "RUNNING") throw new AppError("CONFLICT", "פעולת AI פעילה על הספר. אפשר להחזיר גרסה אחרי שתסתיים.");

  const values = version.values as unknown as VersionValues;
  const current = { values: versionValuesOf(item), descriptionSegs: descSegs(item.textFormat) };
  const patch: Record<string, string | null> = {};
  for (const f of differingFields(values, current.values)) {
    // the book always has a name: a version without one keeps the current name
    if (f === "title" && !values.title) continue;
    patch[f] = values[f];
  }
  const segs = targetSegs({ values, descriptionSegs: descSegs(version.textFormat), formatKnown: version.formatKnown }, current);
  const formatChanged = !sameSegs(segs, current.descriptionSegs);
  if (!Object.keys(patch).length && !formatChanged) throw new AppError("CONFLICT", "הגרסה הזו זהה לפרטים הנוכחיים של הספר");

  const input2: Record<string, unknown> = { ...patch };
  if (formatChanged || "catalogDescription" in patch) input2.textFormat = segs ? { catalogDescription: segs } : null;
  const restored = { versionId: version.id, kind: version.kind, at: version.at.toISOString(), userId: version.userId };
  await updateItem(user, itemId, input2 as Parameters<typeof updateItem>[2], {
    expectedVersion: item.detailsVersion,
    source: "manual",
    versionSource: "restore",
    versionMeta: restored,
    auditData: { restoredVersionId: version.id, restoredVersionKind: version.kind, restoredVersionAt: restored.at },
    inTx: async (tx) => {
      // the details being replaced (read before the update, under the same version check) are a version before the swap
      await ensureCurrentSaved(tx, item, user.userId);
      await audit(user, {
        action: "item_version.restored",
        entityType: "inventory",
        entityId: itemId,
        inventoryItemId: itemId,
        data: { versionId: version.id, kind: version.kind, versionAt: restored.at, versionUserId: version.userId, reconstructed: version.reconstructed, fields: Object.keys(patch), formatChanged },
      }, tx);
    },
  });
  return { fields: Object.keys(patch), formatChanged };
}
