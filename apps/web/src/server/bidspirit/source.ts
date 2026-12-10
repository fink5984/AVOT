import "server-only";
import { createHash } from "node:crypto";
import { db } from "../db";
import { money } from "../services/lot-pricing";
import { effectiveLotGallery } from "../services/gallery";
import { designOfLot, publishableCover, wideCoverOf, widePreviewKey } from "../services/designs";
import { storage } from "../storage";
import { defaultSourceKind, sourceFileOf, sourceFingerprint } from "../services/crops";
import { photoReadinessMany, type PhotoReadiness } from "../services/photo-readiness";
import { isLotTextApproved } from "../services/lot-approval-state";
import { sameText } from "../ai/text";
import { ITEM_FORMAT_FIELDS, readTextFormat } from "@/lib/rich-text";
import type { PictureRef, SourceLot } from "./mapper";
import { cleanTags } from "./tags";
import { PHOTO_CATEGORIES } from "@avot/shared";

/*
 * Reads a catalog's lots as AVOT PUBLISHES them - the same rules the catalog ZIP export and the designed cover use -
 * together with the facts the readiness check needs. Nothing here writes.
 *
 *  title / description  combined lot: the lot's own; ordinary lot: the lot's catalog text, else the book's
 *  pictures             the lot's designed cover (as it looks now, also one that waits for a fix), then the lot's
 *                       published gallery (or every photo)
 */

export interface PictureOptions {
  /** "catalog" = the lot's published gallery, "all" = every photo of its books */
  pictures: "catalog" | "all";
  includeCover: boolean;
  /** every lot is shown large on the platform: its cover is the wide picture (when there is one) */
  largeDisplay?: boolean;
}

export interface LotFacts {
  lotId: string;
  assignmentStatus: string;
  commercialStatus: string;
  mergedAway: boolean;
  combined: boolean;
  descriptionNeedsUpdate: boolean;
  lotTextApproved: boolean;
  lotAiRunning: boolean;
  /** the lot's chosen main photo no longer exists */
  mainPhotoDeleted: boolean;
  books: {
    itemId: string;
    inventoryNumber: string;
    reviewStatus: string;
    aiStatus: string;
    consignorId: string | null;
    photos: PhotoReadiness;
    openConsignorRequest: boolean;
  }[];
  /** pictures that should be published but have no readable file */
  brokenPictures: string[];
  /** the lot's designed cover: none = no design, or the plain photo was chosen */
  cover: "none" | "current" | "flagged" | "rendering" | "outdated";
  /** what is to be fixed in a cover that is published as it is, or has no picture yet */
  coverNote?: string | null;
  /** the lot's consignor when it was not linked to a platform seller (filled in by the synchronization) */
  unlinkedConsignor?: string | null;
  /** its number is still held on the platform by an item of a lot being combined (filled in by the synchronization) */
  numberWaits?: boolean;
  /** an ordinary lot whose catalog text differs from the book's approved draft (the system has no approval of its own for it) */
  dedicatedText: boolean;
}

export interface LoadedLot {
  source: SourceLot;
  facts: LotFacts;
}

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 24);

/** at most `n` at a time: a catalog of hundreds of lots must not open hundreds of database queries at once */
async function mapLimit<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
    }),
  );
  return out;
}

const assetInclude = { files: true } as const;

export async function loadCatalogLots(organizationId: string, catalogId: string, options: PictureOptions, lotIds?: string[]): Promise<LoadedLot[]> {
  const lots = await db.lot.findMany({
    where: { catalogId, organizationId, ...(lotIds ? { id: { in: lotIds } } : { assignmentStatus: "ACTIVE", mergedIntoLotId: null }) },
    orderBy: { lotNumber: "asc" },
    include: {
      members: { where: { removedAt: null }, orderBy: { sortOrder: "asc" }, include: { item: { include: { categories: { include: { category: true } } } } } },
      item: { include: { categories: { include: { category: true } } } },
    },
  });
  if (!lots.length) return [];
  const itemIds = [...new Set(lots.flatMap((l) => (l.members.length ? l.members.map((m) => m.inventoryItemId) : [l.inventoryItemId])))];
  const [photoReady, requests, aiRuns, assets] = await Promise.all([
    photoReadinessMany(itemIds, db, { action: "approve" }),
    db.consignorChangeRequest.findMany({ where: { inventoryItemId: { in: itemIds }, status: { in: ["SUBMITTED", "IN_REVIEW"] } }, select: { inventoryItemId: true } }),
    db.lotAiRun.findMany({ where: { lotId: { in: lots.map((l) => l.id) }, status: { in: ["QUEUED", "RUNNING"] } }, select: { lotId: true } }),
    db.photoAsset.findMany({ where: { inventoryItemId: { in: itemIds }, deletedAt: null }, include: assetInclude }),
  ]);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const waiting = new Set(requests.map((r) => r.inventoryItemId));
  const running = new Set(aiRuns.map((r) => r.lotId));

  return mapLimit(lots, 6, async (lot) => {
    const items = lot.members.length ? lot.members.map((m) => m.item) : [lot.item];
    const combined = items.length > 1;
    const first = items[0]!;
    const broken: string[] = [];

    /* pictures */
    const images: PictureRef[] = [];
    const bookLabel = new Map(items.map((it) => [it.id, it.inventoryNumber]));
    const photo = (assetId: string): PictureRef | null => {
      const a = assetById.get(assetId);
      if (!a) return null;
      const kind = defaultSourceKind(a);
      const file = sourceFileOf(a, kind);
      const label = `תמונה ${a.sequence} · ${bookLabel.get(a.inventoryItemId) ?? ""}`;
      if (!file) {
        broken.push(label);
        return null;
      }
      const original = a.files.find((f) => f.role === "PRIMARY");
      return { key: `a:${a.id}`, fingerprint: sha([sourceFingerprint(a, kind), original?.sha256 ?? null]), kind: "photo", storageKey: file.key, rotation: a.rotation, inventoryItemId: a.inventoryItemId, label };
    };

    if (options.pictures === "catalog") {
      const gallery = await effectiveLotGallery(lot.id);
      const cropIds = gallery.pictures.map((p) => p.cropId).filter((x): x is string => !!x);
      const crops = cropIds.length ? await db.itemCrop.findMany({ where: { id: { in: cropIds }, removedAt: null } }) : [];
      for (const p of gallery.pictures) {
        if (!p.cropId) {
          const ref = photo(p.assetId);
          if (ref) images.push(ref);
          continue;
        }
        const c = crops.find((x) => x.id === p.cropId);
        if (c) images.push({ key: `c:${c.id}`, fingerprint: sha([c.storageKey]), kind: "crop", storageKey: c.storageKey, rotation: 0, inventoryItemId: c.inventoryItemId, label: `פרט${c.caption ? `: ${c.caption}` : ""} · ${bookLabel.get(c.inventoryItemId) ?? ""}` });
      }
    } else {
      const bookOrder = new Map(items.map((it, i) => [it.id, i]));
      const category = new Map(PHOTO_CATEGORIES.map((c, i) => [c as string, i]));
      const own = assets
        .filter((a) => bookOrder.has(a.inventoryItemId))
        .sort((a, b) => Number(b.id === lot.primaryAssetId) - Number(a.id === lot.primaryAssetId) || bookOrder.get(a.inventoryItemId)! - bookOrder.get(b.inventoryItemId)! || category.get(a.category)! - category.get(b.category)! || a.sortOrder - b.sortOrder);
      for (const a of own) {
        const ref = photo(a.id);
        if (ref) images.push(ref);
      }
    }

    /* the designed cover goes first. The house's rule: one that waits for a fix goes up as it looks, and is flagged */
    let cover: LotFacts["cover"] = "none";
    let coverNote: string | null = null;
    if (options.includeCover) {
      const design = await designOfLot(lot.id);
      if (design && !design.plainChosen && (design.plan as { family?: string } | null)?.family !== "plain") {
        const add = (storageKey: string, version: string | null) =>
          images.unshift({ key: `d:${design.id}`, fingerprint: sha([storageKey, version]), kind: "cover", storageKey, rotation: 0, inventoryItemId: null, label: "תמונת שער מעוצבת" });
        const current = await publishableCover(lot.id);
        if (current) {
          cover = "current";
          // wide for a large display; until the wide picture exists the ordinary one stays, so nothing is ever without a cover
          const wide = options.largeDisplay ? await wideCoverOf(design) : null;
          if (wide) add(wide.key, `wide:${wide.at.toISOString()}`);
          else add(current.key, design.renderedAt?.toISOString() ?? null);
        } else if (design.status === "PENDING") cover = "rendering";
        else {
          coverNote = design.error ?? "העיצוב שונה ועוד לא הופקה לו תמונה סופית";
          // the newest picture of the design: an edit makes a preview, newer than the last final one
          const previewAt = Number(/preview-(\d+)/.exec(design.previewKey ?? "")?.[1] ?? 0);
          const picture = design.previewKey && (!design.finalKey || previewAt > (design.renderedAt?.getTime() ?? 0)) ? design.previewKey : design.finalKey;
          // never the ordinary picture on a large display: the wide one of the same state, or nothing new (what is up stays)
          const sent = options.largeDisplay && picture ? (picture === design.previewKey ? widePreviewKey(picture) : ((await wideCoverOf(design))?.key ?? null)) : picture;
          if (sent && (!options.largeDisplay || (await storage().exists(sent)))) {
            cover = "flagged";
            add(sent, null);
          } else cover = "outdated";
        }
      }
    }

    /* texts and values */
    const title = combined ? lot.title : lot.shortDescription?.trim() || first.catalogHeadline;
    const description = combined ? lot.description : lot.description?.trim() || first.catalogDescription;
    // the formatting belongs to whichever text is published: the lot's own, or the book's draft
    const descriptionFormat =
      combined || lot.description?.trim() ? readTextFormat(lot.textFormat).description : readTextFormat(first.textFormat, ITEM_FORMAT_FIELDS).catalogDescription;
    const authors = new Set(items.map((it) => (it.author ?? "").trim()));
    const author = combined ? (authors.size === 1 ? [...authors][0]! : null) : lot.author;
    const condition = combined
      ? items.filter((it) => it.conditionNotes?.trim()).map((it) => `${it.title}: ${it.conditionNotes!.trim()}`).join("\n")
      : first.conditionNotes;
    const categories = items.flatMap((it) => it.categories);
    const primary = categories.find((c) => c.isPrimary && c.category.kind === "CONTENT");
    // the platform's tags, from the books themselves (a lot of several books: the first two between them)
    const tags = cleanTags(items.flatMap((it) => it.bidspiritTags ?? []));

    const source: SourceLot = {
      lotId: lot.id,
      lotNumber: lot.lotNumber,
      title: title ?? null,
      description: description ?? null,
      descriptionFormat: descriptionFormat ?? null,
      author: author ?? null,
      condition: condition || null,
      price: money(lot.startingPrice),
      categoryName: primary?.category.name ?? null,
      tags,
      tagsManual: items.some((it) => it.bidspiritTagsManual),
      members: items.map((it) => ({ itemId: it.id, inventoryNumber: it.inventoryNumber, title: it.title })),
      images,
    };
    const facts: LotFacts = {
      lotId: lot.id,
      assignmentStatus: lot.assignmentStatus,
      commercialStatus: lot.commercialStatus,
      mergedAway: !!lot.mergedIntoLotId,
      combined,
      descriptionNeedsUpdate: lot.descriptionNeedsUpdate,
      lotTextApproved: !combined || isLotTextApproved(lot),
      lotAiRunning: running.has(lot.id),
      mainPhotoDeleted: !!lot.primaryAssetId && !assetById.has(lot.primaryAssetId),
      books: items.map((it) => ({
        itemId: it.id,
        inventoryNumber: it.inventoryNumber,
        reviewStatus: it.reviewStatus,
        aiStatus: it.aiStatus,
        consignorId: it.consignorId,
        photos: photoReady.get(it.id)!,
        openConsignorRequest: waiting.has(it.id),
      })),
      brokenPictures: broken,
      cover,
      coverNote,
      dedicatedText: !combined && (!sameText(title ?? null, first.catalogHeadline) || !sameText(description ?? null, first.catalogDescription)),
    };
    return { source, facts };
  });
}
