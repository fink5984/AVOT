import "server-only";
import { Prisma, type InventoryItem } from "@prisma/client";
import type { Tx } from "../db";
import { asJson } from "../json";
import { AI_WRITABLE, type AiWritable } from "../ai/mapper";
import { ITEM_FORMAT_FIELDS, readTextFormat, sameSegments } from "@/lib/rich-text";

/*
 * "גרסאות הספר": the saved states of a book's details - every AI-writable value and the description's formatting,
 * exactly what an approval covers and what "החזרה לגרסה זו" puts back.
 *
 *   EDIT      - after EVERY change of the details, whoever made it and however: a person's edit, an AI addition, an AI
 *               analysis or an applied AI result, a consignor's correction, a restore, an undo. Written in the same
 *               transaction as the change. A person's consecutive manual saves (autosave) within MERGE_MS are one version.
 *   APPROVED  - at every approval (approveReview, reapproveAfterEdit).
 *
 * Before anything replaces the details wholesale (a restore, an AI undo), the details being replaced are made sure to
 * be a version (ensureCurrentSaved): nothing anyone wrote is ever lost, and every replacement can itself be reverted.
 *
 * Kept apart from item-versions.ts (which restores through updateItem) so inventory.ts, item-review.ts and
 * ai-analysis.ts can save a version without an import cycle.
 */

export type VersionKind = "APPROVED" | "EDIT";
export type VersionSource = "created" | "manual" | "ai_addition" | "ai_analysis" | "ai_apply" | "consignor" | "restore" | "ai_undo" | "rewrite_undo" | "before_restore";
export type VersionValues = Record<AiWritable, string | null>;
type ItemState = Pick<InventoryItem, AiWritable | "id" | "organizationId" | "detailsVersion" | "textFormat">;

/** a person's manual saves closer than this to their previous manual save are the same version (autosave) */
export const MERGE_MS = 10 * 60 * 1000;

export function versionValuesOf(item: Pick<InventoryItem, AiWritable>): VersionValues {
  return Object.fromEntries(AI_WRITABLE.map((f) => [f, (item[f] as string | null) ?? null])) as VersionValues;
}

const descSegs = (raw: unknown) => readTextFormat(raw ?? null, ITEM_FORMAT_FIELDS).catalogDescription ?? null;
function sameState(values: unknown, textFormat: unknown, item: ItemState) {
  const v = values as Partial<VersionValues>;
  if (AI_WRITABLE.some((f) => (v[f] ?? null) !== ((item[f] as string | null) ?? null))) return false;
  const a = descSegs(textFormat);
  const b = descSegs(item.textFormat);
  return !a?.length || !b?.length ? !a?.length && !b?.length : sameSegments(a, b);
}

const fmtJson = (raw: unknown) => (raw === null || raw === undefined ? Prisma.DbNull : asJson(raw));

export async function saveVersion(tx: Tx, item: ItemState, kind: VersionKind, opts: { userId: string | null; at?: Date; source?: VersionSource; meta?: Record<string, unknown> }) {
  return tx.inventoryDetailsVersion.create({
    data: {
      organizationId: item.organizationId,
      inventoryItemId: item.id,
      kind,
      source: opts.source ?? null,
      detailsVersion: item.detailsVersion,
      values: asJson(versionValuesOf(item)),
      textFormat: fmtJson(item.textFormat),
      formatKnown: true,
      meta: opts.meta ? asJson(opts.meta) : Prisma.DbNull,
      userId: opts.userId,
      at: opts.at ?? new Date(),
    },
  });
}

/** The details just changed (`item` = the state after the change): kept as a version; a person's autosaves are merged. */
export async function recordEdit(tx: Tx, item: ItemState, opts: { userId: string | null; source: VersionSource; meta?: Record<string, unknown> }) {
  const now = new Date();
  if (opts.source === "manual") {
    const last = await tx.inventoryDetailsVersion.findFirst({ where: { inventoryItemId: item.id }, orderBy: [{ at: "desc" }, { createdAt: "desc" }] });
    if (last && last.kind === "EDIT" && last.source === "manual" && !last.reconstructed && last.userId === opts.userId && now.getTime() - last.at.getTime() < MERGE_MS) {
      return tx.inventoryDetailsVersion.update({ where: { id: last.id }, data: { values: asJson(versionValuesOf(item)), textFormat: fmtJson(item.textFormat), detailsVersion: item.detailsVersion, at: now } });
    }
  }
  return saveVersion(tx, item, "EDIT", { userId: opts.userId, source: opts.source, meta: opts.meta, at: now });
}

/**
 * Before the details are replaced wholesale: the current details must be a version. Usually they already are (the last
 * EDIT / APPROVED); details from before versions were saved are kept now ("before_restore").
 */
export async function ensureCurrentSaved(tx: Tx, item: ItemState, userId: string | null) {
  const last = await tx.inventoryDetailsVersion.findFirst({ where: { inventoryItemId: item.id }, orderBy: [{ at: "desc" }, { createdAt: "desc" }] });
  if (last && sameState(last.values, last.textFormat, item)) return last;
  // a moment before the change that follows in the same transaction, so the list keeps the order
  return saveVersion(tx, item, "EDIT", { userId, source: "before_restore", at: new Date(Date.now() - 1) });
}
