import "server-only";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db, type Tx } from "../db";
import { asJson } from "../json";
import { ITEM_FORMAT_FIELDS, formatToStore, readTextFormat, segmentsSchema, type Segment } from "@/lib/rich-text";
import { sameFormattedText } from "@/lib/text-diff";
import { draftComparison, lotOpenForCatalogText } from "./lot-sync";

/*
 * The text a consignor may propose a correction to, and how it is compared. Shared by the portal (consignor side) and
 * the "שינויי המפקיד" review (editor side), so both always mean the same thing by "the official text" and "a change".
 *
 * The OFFICIAL text of a book is its catalog draft on the inventory item (catalogHeadline / catalogDescription and the
 * description's bold / underline / color in textFormat). It is what a lot of an ordinary, open catalog follows
 * (lot-sync.ts). A combined lot's shared text, and a lot text dedicated to its catalog, are never the consignor's to edit.
 */

export interface CatalogText {
  headline: string | null;
  description: string | null;
  /** formatting segments of the description (null = plain) */
  format: Segment[] | null;
}

export const FIELDS = ["headline", "description"] as const;
export type ConsignorField = (typeof FIELDS)[number];
export const FIELD_LABEL: Record<ConsignorField, string> = { headline: "כותרת קטלוגית", description: "תיאור קטלוגי" };

export function officialOf(item: { catalogHeadline: string | null; catalogDescription: string | null; textFormat: unknown }): CatalogText {
  const segs = readTextFormat(item.textFormat, ITEM_FORMAT_FIELDS).catalogDescription;
  return { headline: item.catalogHeadline ?? null, description: item.catalogDescription ?? null, format: formatToStore(segs, item.catalogDescription ?? null) ?? null };
}

export const readSegments = (raw: unknown): Segment[] | null => {
  const p = segmentsSchema.nullish().safeParse(raw);
  return p.success && p.data ? p.data : null;
};

export const textInputSchema = z.object({
  headline: z.string().max(500, "הכותרת ארוכה מדי").nullish(),
  description: z.string().max(20000, "התיאור ארוך מדי").nullish(),
  format: segmentsSchema.nullish(),
});

/** A proposal as it is stored: trimmed, empty = null, formatting kept only while it spells exactly the stored text. */
export function normalizeText(input: z.infer<typeof textInputSchema>): CatalogText {
  const headline = input.headline?.trim() || null;
  const description = input.description?.trim() || null;
  return { headline, description, format: formatToStore(input.format ?? undefined, description) ?? null };
}

export const sameHeadline = (a: string | null | undefined, b: string | null | undefined) => (a?.trim() || null) === (b?.trim() || null);
export const sameDescription = (a: Pick<CatalogText, "description" | "format">, b: Pick<CatalogText, "description" | "format">) => sameFormattedText(a.description, a.format, b.description, b.format);

/** The fields a proposal changes against its base (a formatting-only change of the description counts as "description"). */
export function changedFields(base: CatalogText, proposed: CatalogText): ConsignorField[] {
  const out: ConsignorField[] = [];
  if (!sameHeadline(base.headline, proposed.headline)) out.push("headline");
  if (!sameDescription(base, proposed)) out.push("description");
  return out;
}

export const formatJson = (segs: Segment[] | null): Prisma.InputJsonValue | undefined => (segs && segs.length ? asJson(segs) : undefined);

/** Where an approved correction lands, as the reviewer must see it BEFORE approving. */
export type LotTarget =
  | { kind: "none" }
  /** no active lot, but the book's latest lot ended (sold / unsold / withdrawn): that published text is history, never touched */
  | { kind: "ended"; lotId: string; lotNumber: number; catalogId: string; catalogName: string; catalogNumber: string; commercialStatus: string }
  | {
      kind: "single" | "combined";
      lotId: string;
      lotNumber: number;
      catalogId: string;
      catalogName: string;
      catalogNumber: string;
      catalogStatus: "DRAFT" | "ACTIVE" | "ARCHIVED";
      commercialStatus: string;
      /** the lot's text may still change (assignment active, catalog not archived, not offered / sold) */
      open: boolean;
      /** single lot: its text is the book's text (it follows the book automatically) */
      synced: boolean;
      /** single lot: which of its two texts still equal the book's (each follows on its own) */
      headlineSynced: boolean;
      descriptionSynced: boolean;
      lotHeadline: string | null;
      lotDescription: string | null;
    };

export async function lotTargetOf(itemId: string, item: { catalogHeadline: string | null; catalogDescription: string | null }, tx: Tx = db): Promise<LotTarget> {
  const member = await tx.lotMember.findFirst({
    where: { inventoryItemId: itemId, isActive: true, removedAt: null },
    include: { lot: { include: { catalog: { select: { id: true, name: true, number: true, status: true } } } } },
  });
  if (!member) {
    const last = await tx.lotMember.findFirst({
      where: { inventoryItemId: itemId, removedAt: null, lot: { mergedIntoLotId: null, assignmentStatus: "ENDED" } },
      orderBy: { lot: { assignedAt: "desc" } },
      include: { lot: { include: { catalog: { select: { id: true, name: true, number: true } } } } },
    });
    if (!last) return { kind: "none" };
    return { kind: "ended", lotId: last.lot.id, lotNumber: last.lot.lotNumber, catalogId: last.lot.catalog.id, catalogName: last.lot.catalog.name, catalogNumber: last.lot.catalog.number, commercialStatus: last.lot.commercialStatus };
  }
  const lot = member.lot;
  const books = await tx.lotMember.count({ where: { lotId: lot.id, removedAt: null } });
  const cmp = draftComparison(item, lot);
  return {
    kind: books > 1 ? "combined" : "single",
    lotId: lot.id,
    lotNumber: lot.lotNumber,
    catalogId: lot.catalog.id,
    catalogName: lot.catalog.name,
    catalogNumber: lot.catalog.number,
    catalogStatus: lot.catalog.status,
    commercialStatus: lot.commercialStatus,
    open: lotOpenForCatalogText(lot),
    synced: books <= 1 && cmp.synced,
    headlineSynced: books <= 1 && (cmp.headline || !lot.shortDescription?.trim()),
    descriptionSynced: books <= 1 && (cmp.description || !lot.description?.trim()),
    lotHeadline: lot.shortDescription,
    lotDescription: lot.description,
  };
}

/** Books with an open request (for list badges): itemId → request id. */
export async function openChangeRequests(orgId: string, itemIds: string[]): Promise<Map<string, string>> {
  if (!itemIds.length) return new Map();
  const rows = await db.consignorChangeRequest.findMany({ where: { organizationId: orgId, inventoryItemId: { in: itemIds }, status: { in: ["SUBMITTED", "IN_REVIEW"] } }, select: { id: true, inventoryItemId: true } });
  return new Map(rows.map((r) => [r.inventoryItemId, r.id]));
}

