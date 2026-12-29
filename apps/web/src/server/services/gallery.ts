import "server-only";
import { z } from "zod";
import { PHOTO_CATEGORIES } from "@avot/shared";
import { db, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { cropDto, itemCrops } from "./crops";
import { resolvePipelineSettings, type PipelineSettingsInput } from "../ai/pipeline-settings";

/*
 * Which pictures of a book go to the catalog.
 *
 *  - ItemGalleryEntry: the recommendation of the AI (aiSelected / aiSortOrder / aiMain, with the reason and the
 *    findings each picture proves) and the choice in force (selected / sortOrder / isMain). Removing a picture from the
 *    gallery never deletes it.
 *  - The book's gallery is IN FORCE once a person edited it or approved the book; until then nothing changes for anyone.
 *  - A catalog lot decides for itself: when the lot has its own choices (LotDisplayAsset / LotDisplayCrop rows) they win;
 *    only a lot with none follows the book's gallery. A recommendation never overwrites a lot's manual choice.
 */

export interface EvidenceRef {
  key: string;
  label: string;
}

export interface GalleryRef {
  assetId?: string | null;
  cropId?: string | null;
}
const refKey = (r: GalleryRef) => (r.cropId ? `c:${r.cropId}` : `a:${r.assetId}`);

export interface AiGalleryItem extends GalleryRef {
  reason: string;
  evidenceFor: EvidenceRef[];
}

/**
 * Writes the AI's choice. It is the book's catalog gallery at once, without an approval step. A gallery a person
 * already edited keeps their choice; only the AI columns change.
 */
export async function writeAiGallery(tx: Tx, organizationId: string, itemId: string, picks: AiGalleryItem[], main: GalleryRef | null) {
  const [assets, crops, existing, state] = await Promise.all([
    tx.photoAsset.findMany({ where: { inventoryItemId: itemId, deletedAt: null }, orderBy: [{ category: "asc" }, { sortOrder: "asc" }], select: { id: true } }),
    tx.itemCrop.findMany({ where: { inventoryItemId: itemId, removedAt: null }, select: { id: true } }),
    tx.itemGalleryEntry.findMany({ where: { inventoryItemId: itemId } }),
    tx.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { galleryTouchedAt: true } }),
  ]);
  const touched = !!state?.galleryTouchedAt;
  const order = new Map(picks.map((p, i) => [refKey(p), i]));
  const pickBy = new Map(picks.map((p) => [refKey(p), p]));
  const mainKey = main ? refKey(main) : null;
  const refs: GalleryRef[] = [...assets.map((a) => ({ assetId: a.id })), ...crops.map((c) => ({ cropId: c.id }))];
  const have = new Map(existing.map((e) => [refKey(e), e]));
  let extra = picks.length;
  for (const ref of refs) {
    const k = refKey(ref);
    const pick = pickBy.get(k);
    const aiSelected = order.has(k);
    const sort = order.get(k) ?? extra++;
    const ai = { aiSelected, aiSortOrder: aiSelected ? sort : null, aiMain: k === mainKey, reason: pick?.reason ?? null, evidenceFor: asJson(pick?.evidenceFor ?? []), updatedAt: new Date() };
    const row = have.get(k);
    if (row) {
      await tx.itemGalleryEntry.update({ where: { id: row.id }, data: { ...ai, ...(touched ? {} : { selected: aiSelected, sortOrder: sort, isMain: k === mainKey }) } });
    } else {
      // a new picture after a person edited the gallery is offered, not added
      await tx.itemGalleryEntry.create({ data: { organizationId, inventoryItemId: itemId, assetId: ref.assetId ?? null, cropId: ref.cropId ?? null, ...ai, selected: touched ? false : aiSelected, sortOrder: touched ? 10_000 + sort : sort, isMain: touched ? false : k === mainKey } });
    }
  }
}

/** The findings that only this selection no longer proves (a warning, never a block). */
export function unprovenFindings(entries: { selected: boolean; aiSelected: boolean; evidenceFor: unknown }[]): EvidenceRef[] {
  const all = new Map<string, EvidenceRef>();
  const shown = new Set<string>();
  for (const e of entries) {
    for (const ref of (e.evidenceFor as EvidenceRef[] | null) ?? []) {
      all.set(ref.key, ref);
      if (e.selected) shown.add(ref.key);
    }
  }
  return [...all.values()].filter((r) => !shown.has(r.key));
}

export async function getItemGallery(organizationId: string, itemId: string) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId }, select: { id: true, reviewStatus: true, aiState: { select: { galleryTouchedAt: true, galleryStale: true } } } });
  if (!item) throw notFound("הספר");
  const [assets, crops, entries] = await Promise.all([
    db.photoAsset.findMany({ where: { inventoryItemId: itemId, deletedAt: null }, orderBy: [{ category: "asc" }, { sortOrder: "asc" }], select: { id: true, category: true, sortOrder: true, rotation: true, processedKey: true, updatedAt: true, files: { where: { role: "PRIMARY" }, select: { id: true } } } }),
    itemCrops(organizationId, itemId),
    db.itemGalleryEntry.findMany({ where: { inventoryItemId: itemId } }),
  ]);
  const by = new Map(entries.map((e) => [refKey(e), e]));
  const entryView = (ref: GalleryRef) => {
    const e = by.get(refKey(ref));
    return {
      selected: e?.selected ?? false,
      sortOrder: e?.sortOrder ?? 20_000,
      isMain: e?.isMain ?? false,
      aiSelected: e?.aiSelected ?? false,
      aiMain: e?.aiMain ?? false,
      reason: e?.reason ?? null,
      evidenceFor: ((e?.evidenceFor as EvidenceRef[] | null) ?? []) as EvidenceRef[],
    };
  };
  const pictures = [
    ...assets.map((a) => ({
      type: "photo" as const,
      assetId: a.id,
      cropId: null as string | null,
      category: a.category as string,
      /** the view rotation of the photo: the thumbnail file itself is not turned */
      rotation: a.rotation,
      thumbUrl: `/api/assets/${a.id}/thumb?v=${a.updatedAt.getTime()}`,
      previewUrl: `/api/assets/${a.id}/preview?v=${a.updatedAt.getTime()}`,
      fullUrl: a.processedKey ? `/api/assets/${a.id}/processed` : `/api/assets/${a.id}/original`,
      originalUrl: `/api/assets/${a.id}/original`,
      crop: null as ReturnType<typeof cropDto> | null,
      ...entryView({ assetId: a.id }),
    })),
    ...crops.map((c) => ({
      type: "crop" as const,
      assetId: null as string | null,
      cropId: c.id,
      category: "CROP",
      rotation: 0,
      thumbUrl: c.thumbUrl,
      previewUrl: c.url,
      fullUrl: c.url,
      originalUrl: `/api/assets/${c.sourceAssetId}/original`,
      crop: c,
      ...entryView({ cropId: c.id }),
    })),
  ].sort((a, b) => Number(b.selected) - Number(a.selected) || a.sortOrder - b.sortOrder);
  return {
    pictures,
    hasRecommendation: entries.some((e) => e.aiSelected),
    editedByPerson: !!item.aiState?.galleryTouchedAt,
    inForce: entries.some((e) => e.selected),
    stale: item.aiState?.galleryStale ?? null,
    warnings: unprovenFindings(entries),
  };
}
export type ItemGalleryView = Awaited<ReturnType<typeof getItemGallery>>;

export const gallerySaveSchema = z.object({
  /** every selected picture, in order */
  selected: z.array(z.object({ assetId: z.string().uuid().nullish(), cropId: z.string().uuid().nullish() }).refine((r) => !!r.assetId !== !!r.cropId, "בחירה לא תקינה")).max(300),
  main: z.object({ assetId: z.string().uuid().nullish(), cropId: z.string().uuid().nullish() }).nullable(),
});

export async function saveItemGallery(user: UserPrincipal, itemId: string, input: z.infer<typeof gallerySaveSchema>) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, select: { id: true } });
  if (!item) throw notFound("הספר");
  await db.$transaction(async (tx) => {
    const [assets, crops, entries] = await Promise.all([
      tx.photoAsset.findMany({ where: { inventoryItemId: itemId, deletedAt: null }, select: { id: true } }),
      tx.itemCrop.findMany({ where: { inventoryItemId: itemId, removedAt: null }, select: { id: true } }),
      tx.itemGalleryEntry.findMany({ where: { inventoryItemId: itemId } }),
    ]);
    const valid = new Set([...assets.map((a) => refKey({ assetId: a.id })), ...crops.map((c) => refKey({ cropId: c.id }))]);
    const chosen = input.selected.map(refKey);
    if (chosen.some((k) => !valid.has(k))) throw new AppError("CONFLICT", "אחת התמונות כבר אינה קיימת בספר. רעננו ונסו שוב.");
    const order = new Map(chosen.map((k, i) => [k, i]));
    const mainKey = input.main ? refKey(input.main) : (chosen[0] ?? null);
    const have = new Map(entries.map((e) => [refKey(e), e]));
    let rest = chosen.length;
    for (const k of valid) {
      const selected = order.has(k);
      const data = { selected, sortOrder: order.get(k) ?? rest++, isMain: selected && k === mainKey, updatedAt: new Date() };
      const row = have.get(k);
      if (row) await tx.itemGalleryEntry.update({ where: { id: row.id }, data });
      else await tx.itemGalleryEntry.create({ data: { organizationId: user.organizationId, inventoryItemId: itemId, ...(k.startsWith("c:") ? { cropId: k.slice(2) } : { assetId: k.slice(2) }), ...data } });
    }
    await tx.itemAiState.upsert({ where: { inventoryItemId: itemId }, create: { inventoryItemId: itemId, organizationId: user.organizationId, galleryTouchedAt: new Date(), designStale: "הגלריה שונתה" }, update: { galleryTouchedAt: new Date(), galleryStale: null, designStale: "הגלריה שונתה" } });
    await audit(user, { action: "gallery.saved", entityType: "inventory", entityId: itemId, inventoryItemId: itemId, data: { selected: chosen.length } }, tx);
  });
  return getItemGallery(user.organizationId, itemId);
}

/** "איפוס לבחירת ה-AI" */
export async function resetItemGallery(user: UserPrincipal, itemId: string) {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId: user.organizationId }, select: { id: true } });
  if (!item) throw notFound("הספר");
  await db.$transaction(async (tx) => {
    const entries = await tx.itemGalleryEntry.findMany({ where: { inventoryItemId: itemId } });
    if (!entries.some((e) => e.aiSelected)) throw new AppError("CONFLICT", "אין המלצת AI לגלריה של הספר");
    let rest = 1000;
    for (const e of entries) await tx.itemGalleryEntry.update({ where: { id: e.id }, data: { selected: e.aiSelected, sortOrder: e.aiSortOrder ?? rest++, isMain: e.aiMain, updatedAt: new Date() } });
    await tx.itemAiState.updateMany({ where: { inventoryItemId: itemId }, data: { galleryTouchedAt: null, galleryStale: null, designStale: "הגלריה אופסה להמלצת ה-AI" } });
    await audit(user, { action: "gallery.reset_to_ai", entityType: "inventory", entityId: itemId, inventoryItemId: itemId }, tx);
  });
  return getItemGallery(user.organizationId, itemId);
}

/* ───────────── a lot's gallery ───────────── */

export interface EffectivePicture {
  type: "photo" | "crop";
  assetId: string;
  cropId: string | null;
  inventoryItemId: string;
  isMain: boolean;
}

export interface EffectiveGallery {
  /** lot = the lot's own choices; book = the book's gallery; all = no gallery was defined (every photo) */
  source: "lot" | "book" | "all";
  pictures: EffectivePicture[];
}

/**
 * Did a person choose the pictures of this combined lot? A row that neither hides nor places a picture is not a choice.
 */
export const lotHasOwnChoices = (display: { hidden: boolean; sortOrder: number | null }[], cropRows: number) => cropRows > 0 || display.some((d) => d.hidden || d.sortOrder !== null);

/**
 * A lot of several books has the pictures of one lot, not of every book: the house's gallery size, taken from the books
 * in turns (each one's leading picture first), and every book shows at least one.
 */
export function shareBetweenBooks<T>(books: T[][], size: number): T[] {
  let left = Math.max(size, books.filter((b) => b.length).length);
  const taken = books.map(() => 0);
  for (let round = 0; left > 0 && books.some((b) => b.length > round); round++) {
    for (let i = 0; i < books.length && left > 0; i++) {
      if (books[i]!.length <= round) continue;
      taken[i] = taken[i]! + 1;
      left--;
    }
  }
  return books.flatMap((b, i) => b.slice(0, taken[i]));
}

/**
 * The pictures of a lot as they are published, in order. Rules in the file comment. A combined lot keeps the books'
 * order; each book follows the same rules, and unless a person chose the lot's pictures they share one gallery's size.
 */
/** What a lot's published gallery is decided from. A catalog reads it for all its lots at once. */
export interface LotGalleryData {
  lot: { primaryAssetId: string | null; inventoryItemId: string; members: { inventoryItemId: string }[] };
  display: { assetId: string; hidden: boolean; sortOrder: number | null }[];
  displayCrops: { cropId: string; hidden: boolean; sortOrder: number | null }[];
  /** the books' photos that were not removed */
  assets: { id: string; inventoryItemId: string; category: string; sortOrder: number }[];
  entries: { inventoryItemId: string; assetId: string | null; cropId: string | null; selected: boolean; sortOrder: number; isMain: boolean; crop: { sourceAssetId: string; removedAt: Date | null } | null }[];
  /** close-ups that were not removed, at least every one the lot chose */
  liveCrops: { id: string; sourceAssetId: string; inventoryItemId: string }[];
  /** how many pictures a lot of several books shares between them */
  galleryMax: number;
}

/** The house's gallery size, which a lot of several books shares between them. */
export async function galleryMaxOf(organizationId: string, tx: Tx = db): Promise<number> {
  const settings = await tx.aiSettings.findUnique({ where: { organizationId }, select: { pipeline: true } });
  return resolvePipelineSettings(settings?.pipeline as PipelineSettingsInput | null).gallery.targetMax;
}

export function galleryFrom({ lot, display, displayCrops, assets, entries, liveCrops, galleryMax }: LotGalleryData): EffectiveGallery {
  const itemIds = lot.members.length ? lot.members.map((m) => m.inventoryItemId) : [lot.inventoryItemId];
  const bookOrder = new Map(itemIds.map((id, i) => [id, i]));
  const catOrder = new Map(PHOTO_CATEGORIES.map((c, i) => [c as string, i]));
  const natural = (a: (typeof assets)[number], b: (typeof assets)[number]) => bookOrder.get(a.inventoryItemId)! - bookOrder.get(b.inventoryItemId)! || catOrder.get(a.category)! - catOrder.get(b.category)! || a.sortOrder - b.sortOrder;
  const mainFirst = (list: EffectivePicture[]) => {
    const main = lot.primaryAssetId ? list.find((p) => p.type === "photo" && p.assetId === lot.primaryAssetId) : undefined;
    const marked = main ? list.map((p) => ({ ...p, isMain: p === main })) : list;
    return [...marked.filter((p) => p.isMain), ...marked.filter((p) => !p.isMain)];
  };

  const combined = itemIds.length > 1;
  if (combined ? lotHasOwnChoices(display, displayCrops.length) : display.length || displayCrops.length) {
    const byAsset = new Map(display.map((d) => [d.assetId, d]));
    const photos = assets
      .filter((a) => !byAsset.get(a.id)?.hidden)
      .sort((a, b) => (byAsset.get(a.id)?.sortOrder ?? 1_000_000) - (byAsset.get(b.id)?.sortOrder ?? 1_000_000) || natural(a, b))
      .map((a) => ({ picture: { type: "photo" as const, assetId: a.id, cropId: null, inventoryItemId: a.inventoryItemId, isMain: false }, order: byAsset.get(a.id)?.sortOrder ?? 1_000_000 }));
    // close-ups appear in a lot only when the lot chose them
    const wanted = new Set(displayCrops.filter((d) => !d.hidden).map((d) => d.cropId));
    const cropRows = liveCrops.filter((c) => wanted.has(c.id));
    const cropOrder = new Map(displayCrops.map((d) => [d.cropId, d.sortOrder ?? 2_000_000]));
    const crops = cropRows.map((c) => ({ picture: { type: "crop" as const, assetId: c.sourceAssetId, cropId: c.id, inventoryItemId: c.inventoryItemId, isMain: false }, order: cropOrder.get(c.id)! }));
    const merged = [...photos, ...crops].sort((a, b) => a.order - b.order).map((x) => x.picture);
    return { source: "lot", pictures: mainFirst(merged) };
  }

  // a book with chosen pictures (the AI's or a person's) shows them; one without any shows all its photos
  const inForce = new Set(entries.filter((e) => e.selected).map((e) => e.inventoryItemId));
  const books: EffectivePicture[][] = [];
  let source: EffectiveGallery["source"] = "all";
  for (const itemId of itemIds) {
    const out: EffectivePicture[] = [];
    books.push(out);
    if (inForce.has(itemId)) {
      source = "book";
      const live = new Set(assets.map((a) => a.id));
      const chosen = entries
        .filter((e) => e.inventoryItemId === itemId && e.selected && (e.crop ? !e.crop.removedAt && live.has(e.crop.sourceAssetId) : !!e.assetId && live.has(e.assetId)))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      out.push(...chosen.map((e) => ({ type: e.cropId ? ("crop" as const) : ("photo" as const), assetId: e.crop ? e.crop.sourceAssetId : e.assetId!, cropId: e.cropId, inventoryItemId: itemId, isMain: e.isMain && itemIds[0] === itemId })));
    } else {
      out.push(...assets.filter((a) => a.inventoryItemId === itemId).sort(natural).map((a) => ({ type: "photo" as const, assetId: a.id, cropId: null, inventoryItemId: itemId, isMain: false })));
    }
  }
  const all = books.flat();
  if (!combined) return { source, pictures: mainFirst(all) };
  // the main picture the lot was given is among them, whichever book and place it has
  const main = assets.find((a) => a.id === lot.primaryAssetId);
  if (main) {
    const own = books[bookOrder.get(main.inventoryItemId)!]!;
    const at = own.findIndex((p) => p.type === "photo" && p.assetId === main.id);
    own.unshift(at >= 0 ? own.splice(at, 1)[0]! : { type: "photo", assetId: main.id, cropId: null, inventoryItemId: main.inventoryItemId, isMain: false });
  }
  const shared = shareBetweenBooks(books, galleryMax);
  // what was left out is a choice made here, so screens and files follow it as they follow a book's gallery
  return { source: shared.length < all.length ? "book" : source, pictures: mainFirst(shared) };
}

export async function effectiveLotGallery(lotId: string, tx: Tx = db): Promise<EffectiveGallery> {
  const lot = await tx.lot.findUnique({ where: { id: lotId }, include: { members: { where: { removedAt: null }, orderBy: { sortOrder: "asc" }, select: { inventoryItemId: true } } } });
  if (!lot) return { source: "all", pictures: [] };
  const itemIds = lot.members.length ? lot.members.map((m) => m.inventoryItemId) : [lot.inventoryItemId];
  const [display, displayCrops, assets, entries, galleryMax] = await Promise.all([
    tx.lotDisplayAsset.findMany({ where: { lotId } }),
    tx.lotDisplayCrop.findMany({ where: { lotId } }),
    tx.photoAsset.findMany({ where: { inventoryItemId: { in: itemIds }, deletedAt: null }, select: { id: true, inventoryItemId: true, category: true, sortOrder: true } }),
    tx.itemGalleryEntry.findMany({ where: { inventoryItemId: { in: itemIds } }, include: { crop: { select: { id: true, sourceAssetId: true, removedAt: true } } } }),
    itemIds.length > 1 ? galleryMaxOf(lot.organizationId, tx) : Promise.resolve(0),
  ]);
  const chosen = displayCrops.filter((d) => !d.hidden).map((d) => d.cropId);
  const liveCrops = chosen.length ? await tx.itemCrop.findMany({ where: { id: { in: chosen }, removedAt: null }, select: { id: true, sourceAssetId: true, inventoryItemId: true } }) : [];
  return galleryFrom({ lot, display, displayCrops, assets, entries, liveCrops, galleryMax });
}

/**
 * A combined lot with no choices of its own publishes what each book chose. Before a person changes one thing there, that
 * is written down as the lot's own choices: otherwise hiding one picture would bring back all the pictures not chosen.
 */
export async function keepPublishedAsLotChoices(lotId: string) {
  await db.$transaction(async (tx) => {
    if (lotHasOwnChoices(await tx.lotDisplayAsset.findMany({ where: { lotId } }), await tx.lotDisplayCrop.count({ where: { lotId } }))) return;
    const gallery = await effectiveLotGallery(lotId, tx);
    if (gallery.source !== "book") return;
    const members = await tx.lotMember.findMany({ where: { lotId, removedAt: null }, select: { inventoryItemId: true } });
    const assets = await tx.photoAsset.findMany({ where: { inventoryItemId: { in: members.map((m) => m.inventoryItemId) }, deletedAt: null }, select: { id: true } });
    const place = new Map(gallery.pictures.map((p, i) => [p.cropId ?? p.assetId, i + 1]));
    // rows that chose nothing give way to what is written now
    await tx.lotDisplayAsset.deleteMany({ where: { lotId } });
    await tx.lotDisplayAsset.createMany({ data: assets.map((a) => ({ lotId, assetId: a.id, hidden: !place.has(a.id), sortOrder: place.get(a.id) ?? null })) });
    await tx.lotDisplayCrop.createMany({ data: gallery.pictures.filter((p) => p.cropId).map((p) => ({ lotId, cropId: p.cropId!, hidden: false, sortOrder: place.get(p.cropId!)! })) });
    const main = gallery.pictures.find((p) => p.isMain && p.type === "photo");
    if (main) await tx.lot.updateMany({ where: { id: lotId, primaryAssetId: null }, data: { primaryAssetId: main.assetId } });
  });
}

export const lotCropDisplaySchema = z.object({ crops: z.array(z.object({ cropId: z.string().uuid(), hidden: z.boolean(), sortOrder: z.number().int().min(0).nullable() })).max(100) });

/** A person copies the book's gallery into the lot's own choices (and may then change them there). */
export async function applyBookGalleryToLot(user: UserPrincipal, lotId: string) {
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId: user.organizationId }, include: { members: { where: { removedAt: null }, select: { inventoryItemId: true } } } });
  if (!lot) throw notFound("הפריט בקטלוג");
  const itemIds = lot.members.length ? lot.members.map((m) => m.inventoryItemId) : [lot.inventoryItemId];
  const entries = await db.itemGalleryEntry.findMany({ where: { inventoryItemId: { in: itemIds } }, include: { crop: { select: { removedAt: true } } } });
  if (!entries.some((e) => e.selected)) throw new AppError("CONFLICT", "אין לספר גלריה שאפשר להעתיק");
  const order = new Map(itemIds.map((id, i) => [id, i * 10_000]));
  await db.$transaction(async (tx) => {
    await tx.lotDisplayAsset.deleteMany({ where: { lotId } });
    await tx.lotDisplayCrop.deleteMany({ where: { lotId } });
    // a lot of several books with no choices of its own already shows the books' galleries, shared between them
    for (const e of itemIds.length > 1 ? [] : entries) {
      const sortOrder = e.selected ? order.get(e.inventoryItemId)! + e.sortOrder : null;
      if (e.assetId) await tx.lotDisplayAsset.create({ data: { lotId, assetId: e.assetId, hidden: !e.selected, sortOrder } });
      else if (e.cropId && e.selected && !e.crop?.removedAt) await tx.lotDisplayCrop.create({ data: { lotId, cropId: e.cropId, hidden: false, sortOrder } });
    }
    const main = entries.find((e) => e.isMain && e.assetId && itemIds[0] === e.inventoryItemId);
    if (main) await tx.lot.update({ where: { id: lotId }, data: { primaryAssetId: main.assetId } });
    await audit(user, { action: "gallery.applied_to_lot", entityType: "lot", entityId: lotId, lotId, data: { itemIds } }, tx);
  });
  return effectiveLotGallery(lotId);
}
