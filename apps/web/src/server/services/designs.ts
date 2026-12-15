import { normalizeDashes } from "../ai/text";
import "server-only";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import { Prisma, type ItemDesign, type Job } from "@prisma/client";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import { log } from "../log";
import { asJson } from "../json";
import type { UserPrincipal } from "../auth/principal";
import { assertHouse } from "../auth/houses";
import { keys, storage } from "../storage";
import { deleteDesignCopies, saveDesignCopies } from "./design-thumbs";
import { enqueueJob } from "../jobs/queue";
import { PRIORITY } from "../jobs/lanes";
import { getAiSettings } from "../ai/settings";
import { DESIGN_FAMILIES, type PipelineSettings } from "../ai/pipeline-settings";
import { isLotTextApproved } from "./lot-approval-state";
import { badgeSupported, contentHashOf, keepManual, manualAfterEdit, PROSE_WORDS, repeatsLine, verifyCopy, wordsSupported, autoCopy, lotCopy, yearConflict, yearsIn, type CopyIssue } from "../design/content";
import { LEADS_VERSION, rankLeads, suggestLeads } from "../ai/cover-lead";
import { designCopySchema, MAGNIFIER_SHAPES, type BadgeCode, type DesignCopy } from "../design/types";
import { cutoutOf } from "../design/cutout";
import { straightenPage, trimToItem, validQuad } from "../design/mask";
import { ALL_ARRANGEMENTS, defaultBrief, ENGINE_VERSION, HOUSE_PALETTES, makePlan,PALETTES, planRefs, planSchema, PROFILES, profileShowsLotNumber, variationBrief, type DesignPlan, type PlanBrief, type PlanPicture } from "../design/plan";
import type { Branding, EmbeddedPicture } from "../design/html";
import { brandMarks, renderCover, RendererUnavailable } from "../design/render";
import { cutCrop, pixelBox, sourceFileOf, sourceFingerprint, defaultSourceKind, type SourceKind } from "./crops";
import type { Box } from "../ai/composition";
import { activeLotOfItem, memberItemIds } from "./lot-members";

/*
 * Designed covers. A design = a layout plan (placement only) + the source texts; the image is rendered from them and
 * from the photos, so the same inputs give the same image and a text fix never leaves old words behind.
 *
 *  - every text is re-verified against the catalog text before EVERY render (design/content.ts);
 *  - a final image is rendered only for approved details, and counts as current only while the approved text, the
 *    lot's composition and the source photos are what it was made from;
 *  - only the book's (or the lot's books') photos and close-ups can appear: references are checked on every save.
 */

export type DesignStatus = "PREVIEW" | "PENDING" | "READY" | "STALE" | "BLOCKED" | "FAILED";

interface Subject {
  organizationId: string;
  itemId: string;
  lotId: string | null;
  /** every book of the design (a combined lot has several) */
  itemIds: string[];
  headline: string;
  description: string;
  bookTitle: string;
  author: string | null;
  printPlace: string | null;
  approved: boolean;
  houseId: string | null;
  houseName: string;
  isAvot: boolean;
  lotNumber: number | null;
  lotCompositionVersion: number | null;
}

/** What a design is about: the texts it must agree with (the lot's own catalog text, else the book's) and its branding. */
export async function designSubject(organizationId: string, itemId: string, lotId: string | null): Promise<Subject> {
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId }, select: { id: true, title: true, author: true, printPlace: true, catalogHeadline: true, catalogDescription: true, reviewStatus: true } });
  if (!item) throw notFound("הספר");
  const base = { organizationId, itemId, bookTitle: item.title, author: item.author, printPlace: item.printPlace };
  if (!lotId) return subjectOfBook(organizationId, item);
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId }, include: { catalog: { include: { auctionHouse: true } }, members: { where: { removedAt: null }, orderBy: { sortOrder: "asc" }, include: { item: { select: { reviewStatus: true } } } } } });
  if (!lot) throw notFound("הפריט בקטלוג");
  return subjectOfLot(item, lot);
}

/** The subject of a book's own design. */
export function subjectOfBook(organizationId: string, item: { id: string; title: string; author: string | null; printPlace: string | null; catalogHeadline: string | null; catalogDescription: string | null; reviewStatus: string }): Subject {
  return { organizationId, itemId: item.id, bookTitle: item.title, author: item.author, printPlace: item.printPlace, lotId: null, itemIds: [item.id], headline: item.catalogHeadline ?? "", description: item.catalogDescription ?? "", approved: item.reviewStatus === "APPROVED", houseId: null, houseName: "אבות", isAvot: true, lotNumber: null, lotCompositionVersion: null };
}

/** The subject of a lot's design from the book it stands on and the lot, however they were read. */
export function subjectOfLot(
  item: { id: string; title: string; author: string | null; printPlace: string | null; catalogHeadline: string | null; catalogDescription: string | null; reviewStatus: string },
  lot: Parameters<typeof isLotTextApproved>[0] & { id: string; organizationId: string; inventoryItemId: string; shortDescription: string | null; lotNumber: number; compositionVersion: number; catalog: { auctionHouseId: string; auctionHouse: { name: string; slug: string } }; members: { inventoryItemId: string; item: { reviewStatus: string } }[] },
): Subject {
  const base = { organizationId: lot.organizationId, itemId: item.id, bookTitle: item.title, author: item.author, printPlace: item.printPlace };
  const lotId = lot.id;
  const members = lot.members.length ? lot.members.map((m) => m.inventoryItemId) : [lot.inventoryItemId];
  const combined = members.length > 1;
  return {
    ...base,
    lotId,
    itemIds: members,
    // a lot of several books has no name of one book, and nothing of its first book is said of all of them
    bookTitle: combined ? "" : lot.title || item.title,
    author: combined ? null : item.author,
    printPlace: combined ? null : item.printPlace,
    // a lot of several books has a title and a description, like a book
    headline: combined ? lot.title : lot.shortDescription?.trim() || (item.catalogHeadline ?? ""),
    description: lot.description?.trim() || (combined ? "" : (item.catalogDescription ?? "")),
    // a lot of several books is approved in itself, on top of the approval of each of them
    approved: (lot.members.length ? lot.members.every((m) => m.item.reviewStatus === "APPROVED") : item.reviewStatus === "APPROVED") && (!combined || isLotTextApproved(lot)),
    houseId: lot.catalog.auctionHouseId,
    houseName: lot.catalog.auctionHouse.name,
    isAvot: lot.catalog.auctionHouse.slug === "avot",
    lotNumber: lot.lotNumber,
    lotCompositionVersion: lot.compositionVersion,
  };
}

export const subjectHash = (s: Pick<Subject, "headline" | "description">) => contentHashOf(s.headline, s.description);

/* ───────────── pictures ───────────── */

const ROLE_OF_CATEGORY: Record<string, string> = { COVER: "cover", TITLE_PAGE: "title_page", INTERIOR: "inner_page", EXTERIOR: "binding" };

/** The pictures a design may use, with the role the analysis saw in each (else the photo category). */
export async function designPictures(organizationId: string, itemIds: string[]): Promise<PlanPicture[]> {
  const [assets, crops, runs] = await Promise.all([
    db.photoAsset.findMany({ where: { organizationId, inventoryItemId: { in: itemIds }, deletedAt: null, files: { some: { role: "PRIMARY", uploadStatus: "VERIFIED" } } }, orderBy: [{ category: "asc" }, { sortOrder: "asc" }], select: { id: true, category: true } }),
    db.itemCrop.findMany({ where: { organizationId, inventoryItemId: { in: itemIds }, removedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, kind: true, sourceAssetId: true } }),
    db.inventoryAnalysis.findMany({ where: { inventoryItemId: { in: itemIds }, kind: "catalog_ai", status: "COMPLETED", pipelineVersion: 2 }, orderBy: { finishedAt: "desc" }, take: itemIds.length * 2, select: { outputs: true } }),
  ]);
  const roles = new Map<string, string>();
  for (const r of runs) for (const i of ((r.outputs as { images?: { assetId: string; role: string | null }[] } | null)?.images ?? [])) if (i.role && !roles.has(i.assetId)) roles.set(i.assetId, i.role);
  return [
    ...assets.map((a) => ({ ref: `a:${a.id}`, role: roles.get(a.id) ?? ROLE_OF_CATEGORY[a.category] ?? null, isCrop: false })),
    ...crops.map((c) => ({ ref: `c:${c.id}`, role: c.kind, isCrop: true, sourceRef: `a:${c.sourceAssetId}` })),
  ];
}

const MAX_EMBED = 2200;

async function embed(buffer: Buffer, isCrop: boolean): Promise<EmbeddedPicture> {
  const meta = await sharp(buffer).metadata();
  const base = sharp(buffer).resize({ width: MAX_EMBED, height: MAX_EMBED, fit: "inside", withoutEnlargement: true });
  const alpha = !!meta.hasAlpha;
  const { data, info } = await (alpha ? base.webp({ quality: 92, alphaQuality: 100 }) : base.jpeg({ quality: 90 })).toBuffer({ resolveWithObject: true });
  const stats = await sharp(data).flatten({ background: "#d9ccb0" }).resize(32, 32, { fit: "fill" }).stats();
  const hex = (n: number) => Math.round(Math.min(255, n * 1.04)).toString(16).padStart(2, "0");
  const paper = `#${stats.channels.slice(0, 3).map((c) => hex(c.mean)).join("")}`;
  return { uri: `data:image/${alpha ? "webp" : "jpeg"};base64,${data.toString("base64")}`, width: info.width, height: info.height, paper, isCrop };
}

/** A box grown so that the original area sits inside the inscribed ellipse; null when it would leave the image. */
export function ellipsePad(box: Box): Box | null {
  const k = Math.SQRT2 * 1.02;
  const w = box.w * k;
  const h = box.h * k;
  const x = box.x - (w - box.w) / 2;
  const y = box.y - (h - box.h) / 2;
  return x >= 0 && y >= 0 && x + w <= 1 && y + h <= 1 ? { x, y, w, h } : null;
}

/** A box with a little room on every side (kept inside the image), so a letter at the edge is not cut. */
export function roomyBox(box: Box, margin = 0.16): Box {
  const x = Math.max(0, box.x - box.w * margin);
  const y = Math.max(0, box.y - box.h * margin);
  return { x, y, w: Math.min(1 - x, box.w * (1 + 2 * margin)), h: Math.min(1 - y, box.h * (1 + 2 * margin)) };
}

/** Loads exactly the referenced pictures of the plan from the organization's storage. Unknown references are refused. */
export async function loadPictures(organizationId: string, itemIds: string[], plan: DesignPlan): Promise<{ pictures: Map<string, EmbeddedPicture>; versions: Record<string, string> }> {
  const refs = planRefs(plan);
  const assetIds = refs.filter((r) => r.startsWith("a:")).map((r) => r.slice(2));
  const cropIds = refs.filter((r) => r.startsWith("c:")).map((r) => r.slice(2));
  const [assets, crops] = await Promise.all([
    db.photoAsset.findMany({ where: { id: { in: assetIds }, organizationId, inventoryItemId: { in: itemIds }, deletedAt: null }, include: { files: true } }),
    db.itemCrop.findMany({ where: { id: { in: cropIds }, organizationId, inventoryItemId: { in: itemIds }, removedAt: null }, include: { sourceAsset: { include: { files: true } } } }),
  ]);
  const store = storage();
  const pictures = new Map<string, EmbeddedPicture>();
  const versions: Record<string, string> = {};
  const trimmed = new Set<string>();
  // the pictures laid on the cover stand without any background; the faded page behind them stays a photo
  const onCover = new Set(plan.family === "plain" ? [] : plan.images.map((i) => i.ref));
  for (const a of assets) {
    const kind = defaultSourceKind(a);
    const file = sourceFileOf(a, kind);
    if (!file) throw new AppError("CONFLICT", "אחת מתמונות העיצוב אינה זמינה");
    const cut = onCover.has(`a:${a.id}`) && a.id !== plan.bgPageRef?.slice(2) ? await cutoutOf(a) : null;
    if (cut) trimmed.add(`a:${a.id}`);
    let buffer = cut ?? (await store.getBuffer(file.key));
    buffer = await sharp(buffer).rotate().toBuffer();
    if (a.rotation) buffer = await sharp(buffer).rotate(a.rotation).toBuffer();
    // only the marked area (the title page without the page facing it)
    const area = plan.images.find((i) => i.ref === `a:${a.id}`)?.box;
    if (area) {
      const meta = await sharp(buffer).metadata();
      // a tilted page is laid straight, so nothing of the pages around it comes along
      const quad = validQuad(area.quad);
      buffer = quad ? await straightenPage(buffer, quad) : await sharp(buffer).extract(pixelBox(area, meta.width!, meta.height!, 0.012)).png().toBuffer();
      trimmed.add(`a:${a.id}`);
    }
    if (cut) buffer = await trimToItem(buffer);
    pictures.set(`a:${a.id}`, await embed(buffer, false));
    versions[`a:${a.id}`] = sourceFingerprint(a, file.kind);
  }
  const magnified = new Map(plan.magnifiers.map((m) => [m.ref, m.shape]));
  for (const c of crops) {
    const ref = `c:${c.id}`;
    let picture: EmbeddedPicture | null = null;
    const box = c.box as unknown as Box;
    if (magnified.has(ref)) {
      // a close-up for a magnifier is cut with room around it, from the source, so the shape never cuts the area itself
      const grown = magnified.get(ref) === "rect" ? null : ellipsePad(box);
      const file = sourceFileOf(c.sourceAsset, c.sourceKind as SourceKind);
      if (file && !c.sourceAsset.deletedAt) {
        // no room for the ellipse (or a rectangle): the whole area with a small margin around it
        const cut = await cutCrop(await store.getBuffer(file.key), c.sourceAsset.rotation, grown ?? roomyBox(box));
        picture = { ...(await embed(cut.data, true)), padded: !!grown };
      }
    }
    picture ??= await embed(await store.getBuffer(c.storageKey), true);
    // a close-up that reaches past the page would show the photo's white backdrop: paint it in the paper's colour
    if (magnified.has(ref) && c.sourceKind === "processed" && !c.sourceAsset.deletedAt) {
      const cut = await cutoutOf(c.sourceAsset);
      if (cut) {
        const upright = await sharp(cut).rotate(c.sourceAsset.rotation).png().toBuffer();
        const meta = await sharp(upright).metadata();
        const area = magnified.get(ref) === "rect" ? roomyBox(box) : (ellipsePad(box) ?? roomyBox(box));
        const region = await sharp(upright).extract(pixelBox(area, meta.width!, meta.height!)).flatten({ background: picture.paper }).jpeg({ quality: 92 }).toBuffer();
        picture = { ...(await embed(region, true)), padded: picture.padded };
      }
    }
    // a cut-out is trimmed to the item, so the close-up's place in the photo no longer maps onto it: no connector line
    picture.sourceRef = trimmed.has(`a:${c.sourceAssetId}`) ? null : `a:${c.sourceAssetId}`;
    picture.box = box;
    pictures.set(ref, picture);
    versions[ref] = `${c.updatedAt.getTime()}`;
  }
  const missing = refs.filter((r) => !pictures.has(r));
  if (missing.length) throw new AppError("CONFLICT", "אחת התמונות של העיצוב נמחקה או אינה שייכת לספר", { code: "DESIGN_PICTURE_MISSING" });
  return { pictures, versions };
}

export { pixelBox };

/* ───────────── creating a design ───────────── */

/** Which books get a designed cover automatically (a person can always make one by hand). */
export function wantsDesign(settings: PipelineSettings["design"], a: { houseId: string | null; aiNeeded: boolean; special: boolean; estimate: number | null }): boolean {
  if (!settings.enabled) return false;
  const policy = (a.houseId && settings.houses[a.houseId]) || settings.policy;
  if (policy === "manual") return false;
  if (policy === "special") return a.aiNeeded && a.special;
  if (policy === "premium") return a.special && (a.estimate ?? 0) >= 500;
  return true;
}

/** The plans of the neighbouring items, for variety: the previous lots of the catalog, else the latest book designs. */
async function neighbourPlans(subject: Subject, exceptId: string | null): Promise<DesignPlan[]> {
  let rows: { plan: Prisma.JsonValue }[];
  if (subject.lotId && subject.lotNumber !== null) {
    const lot = await db.lot.findUniqueOrThrow({ where: { id: subject.lotId }, select: { catalogId: true } });
    rows = await db.itemDesign.findMany({ where: { lot: { catalogId: lot.catalogId, lotNumber: { lt: subject.lotNumber } } }, orderBy: { lot: { lotNumber: "desc" } }, take: 3, select: { plan: true } });
  } else {
    rows = await db.itemDesign.findMany({ where: { organizationId: subject.organizationId, lotId: null, ...(exceptId ? { id: { not: exceptId } } : {}) }, orderBy: { createdAt: "desc" }, take: 3, select: { plan: true } });
  }
  return rows.reverse().map((r) => planSchema.safeParse(r.plan)).filter((p): p is z.SafeParseSuccess<DesignPlan> => p.success).map((p) => p.data);
}

/**
 * Whose design a lot's cover is. A lot of ONE book of the Avot house that has no text of its own is the same product as the
 * book in the inventory: it has no design of its own, its cover is the book's (one picture, edited in either place). A lot of
 * several books, a lot of another house, or a lot whose text was written for the lot, has its own.
 */
export async function coverOwner(organizationId: string, itemId: string, lotId: string | null): Promise<{ itemId: string; lotId: string | null; shared: boolean }> {
  if (!lotId) return { itemId, lotId: null, shared: false };
  const lot = await db.lot.findFirst({
    where: { id: lotId, organizationId },
    select: { inventoryItemId: true, shortDescription: true, description: true, item: { select: { catalogHeadline: true, catalogDescription: true } }, catalog: { select: { auctionHouse: { select: { slug: true } } } }, _count: { select: { members: { where: { removedAt: null } } } } },
  });
  if (!lot) return { itemId, lotId, shared: false };
  return sharesBookCover(lot, lot._count.members) ? { itemId: lot.inventoryItemId, lotId: null, shared: true } : { itemId, lotId, shared: false };
}

/** Does the lot use its book's design (see coverOwner)? */
export function sharesBookCover(lot: { shortDescription: string | null; description: string | null; item: { catalogHeadline: string | null; catalogDescription: string | null }; catalog: { auctionHouse: { slug: string } } }, members: number): boolean {
  // blank lines and spaces are not a text of its own: a lot that differs from its book only in them is still the book
  const words = (t: string | null) => normalizeDashes(t ?? "").replace(/[\s\u200e\u200f]+/g, "");
  const own = (t: string | null, book: string | null) => !!words(t) && words(t) !== words(book);
  return members <= 1 && lot.catalog.auctionHouse.slug === "avot" && !own(lot.shortDescription, lot.item.catalogHeadline) && !own(lot.description, lot.item.catalogDescription);
}

export const findDesign = async (organizationId: string, itemId: string, lotId: string | null) => {
  const owner = await coverOwner(organizationId, itemId, lotId);
  return db.itemDesign.findFirst({ where: { organizationId, ...(owner.lotId ? { lotId: owner.lotId } : { inventoryItemId: owner.itemId, lotId: null }) } });
};

/**
 * The book's own cover screen must edit the picture that is PUBLISHED: a book that sits alone in a catalog lot with a text of its
 * own publishes that lot's design, not the book's. Returns that lot (coverOwner then decides between the book's cover and the lot's),
 * or null when the book is in no catalog or in a combined lot (the lot's own screen edits that one).
 */
export async function lotForBookCover(organizationId: string, itemId: string): Promise<string | null> {
  const lot = await activeLotOfItem(itemId);
  if (!lot || lot.organizationId !== organizationId) return null;
  return (await memberItemIds(lot.id)).length === 1 ? lot.id : null;
}

/** The design whose picture a lot publishes (its own, or its book's). */
export async function designOfLot(lotId: string): Promise<ItemDesign | null> {
  const lot = await db.lot.findUnique({ where: { id: lotId }, select: { organizationId: true, inventoryItemId: true } });
  return lot ? findDesign(lot.organizationId, lot.inventoryItemId, lotId) : null;
}

/** a close-up is magnified on a lot's cover only when the lot's own text presents such a thing */
const CLOSEUP_BADGE: Record<string, BadgeCode> = { signature: "SIGNATURE", dedication: "DEDICATION", stamp: "STAMP", gloss: "GLOSSES" };
const LOT_PICTURES = 4;

/**
 * A lot of several books shows the books: the leading picture of each (up to four), cut as the book's own cover cuts it,
 * else the main picture of its gallery.
 */
export async function booksBrief(subject: Subject, pictures: PlanPicture[]): Promise<PlanBrief> {
  const known = new Map(pictures.map((p) => [p.ref, p]));
  const [designs, entries, assets] = await Promise.all([
    db.itemDesign.findMany({ where: { organizationId: subject.organizationId, lotId: null, inventoryItemId: { in: subject.itemIds } } }),
    db.itemGalleryEntry.findMany({ where: { inventoryItemId: { in: subject.itemIds }, selected: true, assetId: { not: null } }, orderBy: [{ isMain: "desc" }, { sortOrder: "asc" }] }),
    db.photoAsset.findMany({ where: { inventoryItemId: { in: subject.itemIds }, deletedAt: null }, select: { id: true, inventoryItemId: true } }),
  ]);
  const text = `${subject.headline}\n${subject.description}`;
  const main: string[] = [];
  const boxes: NonNullable<PlanBrief["boxes"]> = {};
  const magnify: PlanBrief["magnify"] = [];
  for (const itemId of subject.itemIds) {
    const stored = planSchema.safeParse(designs.find((d) => d.inventoryItemId === itemId)?.plan);
    const plan = stored.success ? stored.data : null;
    for (const m of plan?.magnifiers ?? []) {
      const badge = CLOSEUP_BADGE[known.get(m.ref)?.role ?? ""];
      if (!magnify.length && badge && badgeSupported(badge, text)) magnify.push({ ref: m.ref, shape: m.shape });
    }
    if (main.length >= LOT_PICTURES) continue;
    const lead = plan?.images.find((i) => !i.hidden && known.has(i.ref));
    const own = new Set(assets.filter((a) => a.inventoryItemId === itemId).map((a) => `a:${a.id}`));
    const gallery = entries.find((e) => e.inventoryItemId === itemId && known.has(`a:${e.assetId}`));
    const ref = lead?.ref ?? (gallery ? `a:${gallery.assetId}` : defaultBrief(pictures.filter((p) => own.has(p.ref))).main[0]);
    if (!ref) continue;
    main.push(ref);
    if (lead?.box) boxes[ref] = lead.box;
  }
  return { main, boxes, magnify, family: null };
}

export interface DesignSeed {
  brief: PlanBrief | null;
  copy: DesignCopy | null;
  source: "AI" | "AUTO";
}

/**
 * Creates (or, for an AI / automatic source, refreshes) a design. A person's manual design is never replaced: the new
 * AI proposal is only kept as `aiPlan`.
 */
export async function upsertDesign(subject: Subject, seed: DesignSeed, settings: PipelineSettings["design"], opts: { shuffle?: number } = {}): Promise<ItemDesign | null> {
  const pictures = await designPictures(subject.organizationId, subject.itemIds);
  if (!pictures.some((p) => !p.isCrop)) return null;
  const existing = await findDesign(subject.organizationId, subject.itemId, subject.lotId);
  const combined = subject.itemIds.length > 1;
  const text = { headline: subject.headline, description: subject.description };
  const copy = seed.copy ?? (combined ? lotCopy(text) : autoCopy(text, { title: subject.bookTitle, author: subject.author, printPlace: subject.printPlace }));
  const known = new Set(pictures.map((p) => p.ref));
  const asked = seed.brief ?? (combined ? await booksBrief(subject, pictures) : null);
  const brief = asked ? { ...asked, main: asked.main.filter((r) => known.has(r)), magnify: asked.magnify.filter((m) => known.has(m.ref)) } : null;
  const plan = makePlan(pictures, brief, copy, {
    seedKey: `${subject.lotId ?? subject.itemId}`,
    shuffle: opts.shuffle,
    history: await neighbourPlans(subject, existing?.id ?? null),
    families: settings.families,
    languages: settings.languages,
    profile: settings.profile,
    branding: { strip: true, logo: subject.isAvot },
  });
  if (existing) {
    if (existing.planSource === "MANUAL") {
      return db.itemDesign.update({ where: { id: existing.id }, data: { aiPlan: asJson(plan), updatedAt: new Date() } });
    }
    return db.itemDesign.update({ where: { id: existing.id }, data: { plan: asJson(plan), aiPlan: seed.source === "AI" ? asJson(plan) : undefined, planSource: seed.source, copy: asJson(copy), status: existing.finalKey ? "STALE" : "PREVIEW", error: null, updatedAt: new Date() } });
  }
  try {
    return await db.itemDesign.create({
      data: { organizationId: subject.organizationId, inventoryItemId: subject.itemId, lotId: subject.lotId, plan: asJson(plan), aiPlan: seed.source === "AI" ? asJson(plan) : undefined, planSource: seed.source, copy: asJson(copy), status: "PREVIEW", engineVersion: ENGINE_VERSION, profile: plan.profile, lotCompositionVersion: subject.lotCompositionVersion },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return findDesign(subject.organizationId, subject.itemId, subject.lotId);
    throw err;
  }
}

/** A lot's design starts from the book's design (same plan and texts), with the lot's number and house branding. */
export async function lotDesignFromBook(organizationId: string, itemId: string, lotId: string): Promise<ItemDesign | null> {
  // a lot that is the book itself has no design of its own
  if ((await coverOwner(organizationId, itemId, lotId)).shared) return findDesign(organizationId, itemId, lotId);
  const existing = await findDesign(organizationId, itemId, lotId);
  if (existing) return existing;
  const subject = await designSubject(organizationId, itemId, lotId);
  const settings = (await getAiSettings(organizationId)).pipeline.design;
  const book = await findDesign(organizationId, itemId, null);
  if (book && subject.itemIds.length === 1) {
    const plan = planSchema.safeParse(book.plan);
    if (plan.success) {
      const p: DesignPlan = { ...plan.data, branding: { strip: true, logo: subject.isAvot } };
      return db.itemDesign.create({ data: { organizationId, inventoryItemId: itemId, lotId, plan: asJson(p), aiPlan: book.aiPlan ?? undefined, planSource: book.planSource, copy: book.copy ?? undefined, plainChosen: book.plainChosen, status: "PREVIEW", engineVersion: ENGINE_VERSION, profile: p.profile, lotCompositionVersion: subject.lotCompositionVersion } });
    }
  }
  return upsertDesign(subject, { brief: null, copy: null, source: "AUTO" }, settings);
}

/* ───────────── rendering ───────────── */

export interface RenderOutcome {
  status: DesignStatus;
  warnings: string[];
  issues: CopyIssue[];
}

async function brandingFor(subject: Subject): Promise<Branding> {
  return { houseName: subject.houseName, marks: subject.isAvot ? await brandMarks() : null, lotNumber: subject.lotNumber };
}

const parsePlan = (d: ItemDesign) => {
  const r = planSchema.safeParse(d.plan);
  if (!r.success) throw new AppError("CONFLICT", "תוכנית העיצוב השמורה אינה תקינה: צרו וריאציה חדשה");
  return r.data;
};
const copyOf = (d: ItemDesign, subject: Subject): DesignCopy => {
  const r = designCopySchema.safeParse(d.copy);
  return r.success ? r.data : autoCopy({ headline: subject.headline, description: subject.description }, { title: subject.bookTitle });
};

/** Everything a render depends on: a change of any of it makes the final image out of date. */
export function inputHashOf(plan: DesignPlan, copy: DesignCopy, subject: Subject, versions: Record<string, string>): string {
  return contentHashOf(JSON.stringify([plan, copy, versions, profileShowsLotNumber(plan.profile) ? subject.lotNumber : null, subject.houseName, subject.lotCompositionVersion]), `${subject.headline}\n${subject.description}`);
}

/** The loaded pictures of a design, kept for a minute: a person leafing through the big-words variations asks for several looks in a row. */
const loadedPictures = new Map<string, { at: number; value: Promise<Awaited<ReturnType<typeof loadPictures>>> }>();
function loadPicturesBriefly(organizationId: string, itemIds: string[], plan: DesignPlan) {
  const now = Date.now();
  for (const [k, v] of loadedPictures) if (now - v.at > 60_000) loadedPictures.delete(k);
  const key = contentHashOf(JSON.stringify([organizationId, itemIds, plan]), "");
  let hit = loadedPictures.get(key);
  if (!hit) {
    hit = { at: now, value: loadPictures(organizationId, itemIds, plan) };
    hit.value.catch(() => loadedPictures.delete(key));
    loadedPictures.set(key, hit);
  }
  return hit.value;
}

async function renderParts(design: ItemDesign, opts: { brief?: boolean } = {}) {
  const subject = await designSubject(design.organizationId, design.inventoryItemId, design.lotId);
  const plan = parsePlan(design);
  const { pictures, versions } = await (opts.brief ? loadPicturesBriefly(design.organizationId, subject.itemIds, plan) : loadPictures(design.organizationId, subject.itemIds, plan));
  const verified = verifyCopy(copyOf(design, subject), { headline: subject.headline, description: subject.description, bookTitle: subject.bookTitle });
  return { subject, plan, pictures, versions, verified };
}

/** The profile of the picture sent to Bidspirit (every lot there is shown large); the ordinary cover is the design's own profile. */
export const WIDE_PROFILE = "bidspirit_large" as const;

/** the same JSON whatever the order of the keys (the database keeps its own order) */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

const withoutProfile = (plan: unknown) => {
  const { profile: _profile, ...rest } = (plan ?? {}) as Record<string, unknown>;
  return canon(rest);
};

/**
 * The wide (Bidspirit) picture of a design: drawn from the same plan, text and pictures as its final image, and counted
 * only while it still agrees with it - the same approved text, the same photos, the same engine, the same plan.
 */
export async function wideCoverOf(design: ItemDesign): Promise<{ key: string; at: Date } | null> {
  if (!design.finalKey || !design.contentHash) return null;
  return wideFrom(design, await db.itemDesignRender.findMany({ where: { designId: design.id, profile: WIDE_PROFILE, contentHash: design.contentHash, engineVersion: design.engineVersion }, orderBy: { createdAt: "desc" }, take: 1 }));
}

/** `renders` = the design's wide renders, newest first */
export function wideFrom(design: ItemDesign, renders: { contentHash: string | null; engineVersion: string | null; assetVersions: unknown; plan: unknown; storageKey: string; createdAt: Date }[]): { key: string; at: Date } | null {
  if (!design.finalKey || !design.contentHash) return null;
  const render = renders.find((r) => r.contentHash === design.contentHash && r.engineVersion === design.engineVersion);
  if (!render) return null;
  const same = canon(render.assetVersions ?? {}) === canon(design.assetVersions ?? {}) && withoutProfile(render.plan) === withoutProfile(design.plan);
  return same ? { key: render.storageKey, at: render.createdAt } : null;
}

async function drawWide(design: ItemDesign, parts: Awaited<ReturnType<typeof renderParts>>, userId: string | null) {
  const plan = { ...parts.plan, profile: WIDE_PROFILE };
  const r = await renderCover({ plan, copy: parts.verified.copy, pictures: parts.pictures, branding: await brandingFor(parts.subject) });
  const key = keys.design(design.organizationId, design.id, `wide-${Date.now()}-${randomUUID().slice(0, 8)}`);
  await storage().putBuffer(key, r.png, "image/png");
  await saveDesignCopies(key, r.png, ["screen", "thumb"]);
  return { key, plan, width: r.width, height: r.height, userId };
}

/**
 * Makes the wide picture of a design that is already final and fresh but has none (an older design). Nothing else of the
 * design changes. Returns what it did.
 */
export async function renderWide(designId: string, userId: string | null = null): Promise<"made" | "have" | "skipped"> {
  const design = await db.itemDesign.findUnique({ where: { id: designId } });
  if (!design || design.plan == null || !(await freshFinal(design))) return "skipped";
  if (parsePlan(design).profile === WIDE_PROFILE) return "skipped";
  if (await wideCoverOf(design)) return "have";
  const parts = await renderParts(design);
  if (canon(parts.versions) !== canon(design.assetVersions ?? {})) return "skipped";
  const wide = await drawWide(design, parts, userId);
  await db.itemDesignRender.create({ data: { designId: design.id, plan: asJson(wide.plan), copy: asJson(parts.verified.copy), contentHash: design.contentHash, assetVersions: asJson(parts.versions), engineVersion: design.engineVersion, profile: WIDE_PROFILE, storageKey: wide.key, width: wide.width, height: wide.height, createdById: userId } });
  return "made";
}

/** The designs that are final and fresh-looking but have no wide picture yet (to be queued as background jobs). */
export async function designsWithoutWide(organizationId: string): Promise<string[]> {
  return publishedDesigns(organizationId, { NOT: { renders: { some: { profile: WIDE_PROFILE } } } });
}

/** The designs whose big words were not made for the approved text they now show (to be remade as background jobs). */
export async function designsWithoutLeads(organizationId: string): Promise<string[]> {
  const ids = await publishedDesigns(organizationId, {}, true);
  const rows = await db.itemDesign.findMany({ where: { id: { in: ids } }, select: { id: true, copy: true } });
  return rows.filter((r) => !(r.copy as { leadsHash?: string } | null)?.leadsHash?.endsWith(`:v${LEADS_VERSION}`)).map((r) => r.id);
}

/** The final designs something publishes: a book's own, or the lot's own where it differs (combined, another house). */
async function publishedDesigns(organizationId: string, extra: Prisma.ItemDesignWhereInput, withBlocked = false): Promise<string[]> {
  const rows = await db.itemDesign.findMany({
    where: { organizationId, plainChosen: false, ...(withBlocked ? { OR: [{ status: "READY", finalKey: { not: null } }, { status: "BLOCKED" }] } : { status: "READY", finalKey: { not: null } }), ...extra },
    select: { id: true, plan: true },
  });
  const wanted = rows.filter((r) => (r.plan as { family?: string; profile?: string } | null)?.family !== "plain" && (r.plan as { profile?: string } | null)?.profile !== WIDE_PROFILE);
  // a design that nothing publishes (a lot that is the book itself, or one that is no longer in a catalog) is not made
  const out: string[] = [];
  for (const r of wanted) {
    const d = await db.itemDesign.findUnique({ where: { id: r.id }, select: { id: true, organizationId: true, inventoryItemId: true, lotId: true } });
    if (!d) continue;
    if (d.lotId) {
      if ((await coverOwner(d.organizationId, d.inventoryItemId, d.lotId)).shared) continue;
      if (await db.lot.count({ where: { id: d.lotId, OR: [{ mergedIntoLotId: { not: null } }, { assignmentStatus: { not: "ACTIVE" } }] } })) continue;
    }
    out.push(d.id);
  }
  return out;
}

/**
 * The big words of the cover: made once per approved text, with the English and three alternatives, all about what is special
 * in the copy; every one checked against the text and not repeating another line of the cover. The first is the best by the
 * ranking and is the one on the cover; what a person chose by hand is kept. A failure of the AI leaves the cover as it was.
 * An English name the cover does not have yet is completed by the same call.
 */
export async function ensureLeads(designId: string, opts: { force?: boolean } = {}): Promise<"made" | "have" | "skipped"> {
  const design = await db.itemDesign.findUnique({ where: { id: designId } });
  if (!design || design.plainChosen || design.plan == null || parsePlan(design).family === "plain") return "skipped";
  const subject = await designSubject(design.organizationId, design.inventoryItemId, design.lotId);
  if (!subject.approved || !subject.headline.trim()) return "skipped";
  const copy = copyOf(design, subject);
  // the words are made for this text by these rules: new text, or new rules, make them again
  const hash = `${subjectHash(subject)}:v${LEADS_VERSION}`;
  const text = { headline: subject.headline, description: subject.description, bookTitle: subject.bookTitle };
  const shown = verifyCopy(copy, text).copy;
  const current = !opts.force && copy.leadsHash === hash && !!copy.leadOptions;
  if (current && shown.titleEn) return "have";
  const settings = await getAiSettings(design.organizationId);
  if (!settings.pipeline.enabled || !settings.pipeline.design.enabled) return "skipped";
  const answer = await suggestLeads(design.organizationId, design.inventoryItemId, settings, null, { name: shown.titleHe, headline: subject.headline, description: subject.description });
  // the English name belongs to the Hebrew one that is shown
  const named = !shown.titleEn && answer.titleEn ? { titleHe: shown.titleHe, titleEn: answer.titleEn } : {};
  if (current) {
    // the big words are already made for this text: only the name was missing
    if (!named.titleEn) return "have";
    await db.itemDesign.update({ where: { id: design.id }, data: { copy: asJson(keepManual(copy, { ...copy, ...named })), updatedAt: new Date() } });
    return "made";
  }
  const full = `${subject.headline}
${subject.description}`;
  const years = yearConflict(subject.headline, subject.description);
  // what the cover's data allows: a longer Hebrew phrase is not a big word; a longer English line is cut at a word (a copy that
  // does not fit its schema is thrown away whole when read)
  const fitEn = (en: string | null) => {
    if (!en) return null;
    if (en.length <= 80) return en;
    const cut = en.slice(0, 80).replace(/\s+\S*$/, "").replace(/[\s,;:–-]+$/, "");
    return cut.length >= 20 ? cut : null;
  };
  const options = rankLeads(answer.leads.filter((l) => l.he.length <= 60 && wordsSupported(full, l.he, PROSE_WORDS) && !repeatsLine(l.he, [shown.titleHe, shown.subtitleHe, shown.authorHe]) && !(years && yearsIn(l.he).length)))
    .slice(0, 7)
    .map((l) => ({ he: l.he, en: fitEn(l.en), quote: l.quote ? l.quote.slice(0, 400) : null }));
  const next = keepManual(copy, { ...copy, ...named, leadOptions: options, leadsHash: hash, leadHe: options[0]?.he ?? null, leadEn: options[0]?.en ?? null });
  await db.itemDesign.update({ where: { id: design.id }, data: { copy: asJson(next), updatedAt: new Date() } });
  return "made";
}

/** where the wide preview lies beside a preview */
export const widePreviewKey = (previewKey: string) => (/\.png$/.test(previewKey) ? previewKey.replace(/\.png$/, "-wide.png") : `${previewKey}-wide`);

/** A screen-size preview of the design as it would be now. */
export async function renderPreview(designId: string): Promise<RenderOutcome> {
  const design = await db.itemDesign.findUniqueOrThrow({ where: { id: designId } });
  const { subject, plan, pictures, verified } = await renderParts(design);
  // twice the layout size: sharp on the screen, and what a person saves from it is usable
  const r = await renderCover({ plan, copy: verified.copy, pictures, branding: await brandingFor(subject) }, { scale: 2 });
  const previewKey = keys.design(design.organizationId, design.id, `preview-${Date.now()}`);
  await storage().putBuffer(previewKey, r.png, "image/png");
  await saveDesignCopies(previewKey, r.png, ["screen"]);
  // the same, wide, beside it (the one that goes to Bidspirit): a person switching between variations sees both
  if (plan.profile !== WIDE_PROFILE) {
    try {
      const wide = await renderCover({ plan: { ...plan, profile: WIDE_PROFILE }, copy: verified.copy, pictures, branding: await brandingFor(subject) }, { scale: 2 });
      await storage().putBuffer(widePreviewKey(previewKey), wide.png, "image/png");
      await saveDesignCopies(widePreviewKey(previewKey), wide.png, ["screen"]);
    } catch (err) {
      log.warn("wide preview not drawn", { designId, err });
    }
  }
  if (design.previewKey) {
    await storage().delete(design.previewKey).catch(() => undefined);
    await deleteDesignCopies(design.previewKey);
    await storage().delete(widePreviewKey(design.previewKey)).catch(() => undefined);
    await deleteDesignCopies(widePreviewKey(design.previewKey));
  }
  const warnings = [...r.warnings, ...verified.issues.map((i) => `${i.reason}: "${i.value}"`)];
  // a blocked design keeps saying why: the preview only gives it a picture
  await db.itemDesign.update({ where: { id: design.id }, data: { previewKey, warnings: asJson(warnings), error: design.status === "BLOCKED" ? design.error : null, updatedAt: new Date() } });
  return { status: design.status as DesignStatus, warnings, issues: verified.issues };
}

/** The preview of a design made from pictures that were already drawn (a look the person has just chosen), without drawing again. */
async function adoptPreview(designId: string, look: { regular: Buffer; wide: Buffer }) {
  const design = await db.itemDesign.findUniqueOrThrow({ where: { id: designId } });
  const previewKey = keys.design(design.organizationId, design.id, `preview-${Date.now()}`);
  await storage().putBuffer(previewKey, look.regular, "image/png");
  await saveDesignCopies(previewKey, look.regular, ["screen"]);
  await storage().putBuffer(widePreviewKey(previewKey), look.wide, "image/png");
  await saveDesignCopies(widePreviewKey(previewKey), look.wide, ["screen"]);
  if (design.previewKey) {
    await storage().delete(design.previewKey).catch(() => undefined);
    await deleteDesignCopies(design.previewKey);
    await storage().delete(widePreviewKey(design.previewKey)).catch(() => undefined);
    await deleteDesignCopies(widePreviewKey(design.previewKey));
  }
  await db.itemDesign.update({ where: { id: design.id }, data: { previewKey, updatedAt: new Date() } });
}

/** The copy of the design is the same except for the big words (and what follows from choosing them). */
function sameBesidesLead(before: DesignCopy, next: DesignCopy): boolean {
  const rest = (c: DesignCopy) => {
    const { leadHe: _a, leadEn: _b, manual: _c, quotes: _d, ...others } = c;
    return canon(others);
  };
  return rest(before) === rest(next);
}

/**
 * The final image. Only for approved details; an unresolvable contradiction blocks it (the plain main photo is used
 * instead). Texts the catalog text does not support are left out, never shown.
 */
export async function renderFinal(designId: string, userId: string | null = null): Promise<RenderOutcome> {
  const design = await db.itemDesign.findUniqueOrThrow({ where: { id: designId } });
  const subject = await designSubject(design.organizationId, design.inventoryItemId, design.lotId);
  const set = async (status: DesignStatus, error: string | null, extra: Prisma.ItemDesignUpdateInput = {}) => {
    await db.itemDesign.update({ where: { id: design.id }, data: { status, error, updatedAt: new Date(), ...extra } });
  };
  if (design.plainChosen || parsePlan(design).family === "plain") {
    await set("READY", null, { contentHash: subjectHash(subject), warnings: asJson(["נבחרה תמונה רגילה ללא עיצוב"]) });
    return { status: "READY", warnings: [], issues: [] };
  }
  if (!subject.approved) {
    await set(design.finalKey ? "STALE" : "PREVIEW", null);
    return { status: design.finalKey ? "STALE" : "PREVIEW", warnings: ["הפרטים עדיין לא אושרו: תמונה סופית נוצרת רק לאחר אישור"], issues: [] };
  }
  // years that contradict each other do not stop the cover: it is made from what is written, without any year (the check
  // of the text is the editors' work, not a condition for a picture); a note says so
  const yearNote = yearConflict(subject.headline, subject.description) ? "בכותרת ובתיאור מופיעות שנים סותרות: השנה אינה מוצגת בשער" : null;
  try {
    const { plan, pictures, versions, verified } = await renderParts(design);
    if (!verified.copy.titleHe.trim()) {
      await set("BLOCKED", "לא נמצא בתיאור המאושר שם שאפשר להציג בעיצוב");
      return { status: "BLOCKED", warnings: [], issues: verified.issues };
    }
    const hash = subjectHash(subject);
    const inputHash = inputHashOf(plan, verified.copy, subject, versions);
    if (design.status === "READY" && design.inputHash === inputHash && design.finalKey) {
      // unchanged: only the wide picture may be missing (a design made before there was one)
      await renderWide(design.id, userId).catch((err) => log.warn("wide cover not made", { designId: design.id, err }));
      return { status: "READY", warnings: [], issues: verified.issues };
    }
    const r = await renderCover({ plan, copy: verified.copy, pictures, branding: await brandingFor(subject) });
    // the wide picture for Bidspirit comes out of the same data in the same job, so the two are never apart
    const wide = plan.profile === WIDE_PROFILE ? null : await drawWide(design, { subject, plan, pictures, versions, verified }, userId).catch((err) => (log.warn("wide cover not drawn", { designId: design.id, err }), null));
    const key = keys.design(design.organizationId, design.id, `final-${Date.now()}-${randomUUID().slice(0, 8)}`);
    await storage().putBuffer(key, r.png, "image/png");
    await saveDesignCopies(key, r.png, ["screen", "thumb"]);
    // the approved text changed while rendering: this image is not published
    if (subjectHash(await designSubject(design.organizationId, design.inventoryItemId, design.lotId)) !== hash) {
      await storage().delete(key).catch(() => undefined);
      await deleteDesignCopies(key);
      if (wide) {
        await storage().delete(wide.key).catch(() => undefined);
        await deleteDesignCopies(wide.key);
      }
      await set("STALE", "התוכן השתנה בזמן הרינדור");
      return { status: "STALE", warnings: [], issues: verified.issues };
    }
    const warnings = [...(yearNote ? [yearNote] : []), ...r.warnings, ...verified.issues.map((i) => `${i.reason}: "${i.value}"`)];
    await db.$transaction(async (tx) => {
      await tx.itemDesign.update({
        where: { id: design.id },
        data: { status: "READY", finalKey: key, contentHash: hash, inputHash, assetVersions: asJson(versions), engineVersion: ENGINE_VERSION, profile: plan.profile, width: r.width, height: r.height, renderedAt: new Date(), error: null, warnings: asJson(warnings), lotCompositionVersion: subject.lotCompositionVersion, updatedAt: new Date() },
      });
      // every final image is kept (history), never overwritten
      await tx.itemDesignRender.create({ data: { designId: design.id, plan: asJson(plan), copy: asJson(verified.copy), contentHash: hash, assetVersions: asJson(versions), engineVersion: ENGINE_VERSION, profile: plan.profile, storageKey: key, width: r.width, height: r.height, createdById: userId } });
      if (wide) await tx.itemDesignRender.create({ data: { designId: design.id, plan: asJson(wide.plan), copy: asJson(verified.copy), contentHash: hash, assetVersions: asJson(versions), engineVersion: ENGINE_VERSION, profile: WIDE_PROFILE, storageKey: wide.key, width: wide.width, height: wide.height, createdById: userId } });
    });
    if (!design.lotId) await db.itemAiState.updateMany({ where: { inventoryItemId: design.inventoryItemId }, data: { designStale: null } });
    return { status: "READY", warnings, issues: verified.issues };
  } catch (err) {
    const message = err instanceof AppError || err instanceof RendererUnavailable ? err.message : "הרינדור נכשל";
    await set("FAILED", message.slice(0, 500));
    throw err;
  }
}

export async function enqueueRender(organizationId: string, designId: string, createdById: string | null, priority: number = PRIORITY.interactive) {
  await db.itemDesign.update({ where: { id: designId }, data: { status: "PENDING", error: null, updatedAt: new Date() } });
  await enqueueJob({ organizationId, type: "DESIGN_RENDER", payload: { designId, mode: "final" }, priority, createdById, dedupe: "designId" });
}

export async function runDesignRenderJob(job: Job) {
  // mode "direct" (choosing the pictures again) is services/art-direction.ts
  const { designId, mode } = job.payload as { designId: string; mode?: "final" | "preview" | "wide" };
  const design = await db.itemDesign.findUnique({ where: { id: designId } });
  if (!design) return;
  // a lot that is the book itself, or one that is no longer in a catalog, needs no picture of its own
  if (design.lotId && (await coverOwner(design.organizationId, design.inventoryItemId, design.lotId)).shared) return;
  if (design.lotId && (await db.lot.count({ where: { id: design.lotId, OR: [{ mergedIntoLotId: { not: null } }, { assignmentStatus: { not: "ACTIVE" } }] } }))) return;
  try {
    if (mode === "preview") await renderPreview(designId);
    else if (mode === "wide") await renderWide(designId, job.createdById);
    else {
      // the big words come first (a failure of the AI never stops the cover)
      await ensureLeads(designId).catch((err) => log.warn("cover lead not made", { designId, err }));
      await renderFinal(designId, job.createdById);
    }
  } catch (err) {
    if (err instanceof RendererUnavailable || (err instanceof AppError && err.status < 500)) {
      log.warn("design render not possible", { designId, err });
      await db.itemDesign.update({ where: { id: designId }, data: { status: "FAILED", error: err.message.slice(0, 500) } });
      return;
    }
    throw err;
  }
}

/** Is the stored final image still what the current approved content would produce? Only then may it be published. */
export async function freshFinal(design: ItemDesign): Promise<boolean> {
  if (design.status !== "READY" || !design.finalKey || design.plainChosen) return false;
  const subject = await designSubject(design.organizationId, design.inventoryItemId, design.lotId).catch(() => null);
  const ids = versionedAssets(design);
  return isFresh(design, subject, await db.photoAsset.findMany({ where: { id: { in: ids }, deletedAt: null }, include: { files: true } }));
}

/** the photos a final image was made from */
export const versionedAssets = (design: ItemDesign) => Object.keys((design.assetVersions as Record<string, string> | null) ?? {}).filter((r) => r.startsWith("a:")).map((r) => r.slice(2));

/** `assets` = those of them that still exist */
export function isFresh(design: ItemDesign, subject: Subject | null, assets: (Parameters<typeof sourceFingerprint>[0] & Parameters<typeof defaultSourceKind>[0] & { id: string })[]): boolean {
  if (design.status !== "READY" || !design.finalKey || design.plainChosen) return false;
  if (!subject || !subject.approved || design.contentHash !== subjectHash(subject)) return false;
  if (design.lotId && design.lotCompositionVersion !== subject.lotCompositionVersion) return false;
  const versions = (design.assetVersions as Record<string, string> | null) ?? {};
  return versionedAssets(design).every((id) => {
    const a = assets.find((x) => x.id === id);
    return !!a && sourceFingerprint(a, defaultSourceKind(a)) === versions[`a:${id}`];
  });
}

/** The published cover of a lot: its own fresh design, else (an ordinary lot) nothing - the plain photos are used. */
export async function publishableCover(lotId: string): Promise<{ key: string; designId: string } | null> {
  const d = await designOfLot(lotId);
  return d && (await freshFinal(d)) ? { key: d.finalKey!, designId: d.id } : null;
}

/** The text of a book or lot changed: its final images no longer agree with it until re-rendered. */
export async function markDesignsStale(itemId: string, reason: string) {
  await db.itemDesign.updateMany({ where: { OR: [{ inventoryItemId: itemId }, { lot: { members: { some: { inventoryItemId: itemId, removedAt: null } } } }], status: { in: ["READY", "PENDING"] } }, data: { status: "STALE", error: reason } });
}

/** A close-up changed: the previews that show it are made again (queued), so nobody looks at an old picture. */
export async function refreshPreviewsOfCrop(organizationId: string, itemId: string, cropId: string, userId: string | null) {
  const designs = await db.itemDesign.findMany({ where: { organizationId, OR: [{ inventoryItemId: itemId }, { lot: { members: { some: { inventoryItemId: itemId, removedAt: null } } } }] }, select: { id: true, plan: true, finalKey: true, lotId: true, inventoryItemId: true } });
  for (const d of designs) {
    if (!JSON.stringify(d.plan).includes(`c:${cropId}`)) continue;
    try {
      await renderPreview(d.id);
    } catch (err) {
      log.warn("preview refresh failed", { designId: d.id, err });
      await enqueueJob({ organizationId, type: "DESIGN_RENDER", payload: { designId: d.id, mode: "preview" }, createdById: userId });
    }
    // the change IS the production: the final pictures (the ordinary and the wide one for Bidspirit) are made again at once,
    // so the published cover never waits for a person to ask for it
    if (d.finalKey && (await designSubject(organizationId, d.inventoryItemId, d.lotId).then((x) => x.approved).catch(() => false))) await enqueueRender(organizationId, d.id, userId);
  }
}

/* ───────────── editing ───────────── */

export async function designView(user: UserPrincipal, itemId: string, lotId: string | null) {
  // from a lot of one book the cover shown (and edited) is the book's own
  const owner = await coverOwner(user.organizationId, itemId, lotId);
  ({ itemId, lotId } = owner);
  const subject = await designSubject(user.organizationId, itemId, lotId);
  if (subject.houseId) assertHouse(user, subject.houseId);
  const design = await findDesign(user.organizationId, itemId, lotId);
  const pictures = await designPictures(user.organizationId, subject.itemIds);
  const settings = (await getAiSettings(user.organizationId)).pipeline.design;
  const activeLot = lotId ? null : await activeLotOfItem(itemId);
  const options = { families: settings.families, allFamilies: DESIGN_FAMILIES, palettes: HOUSE_PALETTES, arrangements: ALL_ARRANGEMENTS, profiles: PROFILES, shapes: MAGNIFIER_SHAPES };
  const base = { isLot: !!lotId, combined: subject.itemIds.length > 1, pictures, options, approved: subject.approved, lotNumber: subject.lotNumber, activeLotId: activeLot?.id ?? null, enabled: settings.enabled, /** this is the book's cover, also shown on its lot */ sharedWithLot: owner.shared };
  if (!design) return { ...base, design: null };
  const plan = planSchema.safeParse(design.plan);
  const verified = verifyCopy(copyOf(design, subject), { headline: subject.headline, description: subject.description, bookTitle: subject.bookTitle });
  const fresh = await freshFinal(design);
  return {
    ...base,
    design: {
      id: design.id,
      status: (design.status === "READY" && !fresh && !design.plainChosen && plan.success && plan.data.family !== "plain" ? "STALE" : design.status) as DesignStatus,
      fresh,
      plan: plan.success ? plan.data : null,
      planSource: design.planSource,
      hasAiPlan: !!design.aiPlan,
      plainChosen: design.plainChosen,
      copy: copyOf(design, subject),
      verified: verified.copy,
      issues: verified.issues,
      warnings: (design.warnings as string[] | null) ?? [],
      error: design.error,
      renderedAt: design.renderedAt?.toISOString() ?? null,
      previewUrl: design.previewKey ? `/api/designs/${design.id}/image?kind=preview&v=${design.updatedAt.getTime()}` : null,
      finalUrl: design.finalKey ? `/api/designs/${design.id}/image?kind=final&v=${design.renderedAt?.getTime() ?? 0}` : null,
      // the picture that goes to Bidspirit (wide), when it exists and agrees with the final image
      wideUrl: fresh && (await wideCoverOf(design)) ? `/api/designs/${design.id}/image?kind=final&variant=bidspirit&v=${design.renderedAt?.getTime() ?? 0}` : null,
      widePreviewUrl: design.previewKey && (await storage().exists(widePreviewKey(design.previewKey))) ? `/api/designs/${design.id}/image?kind=preview&variant=bidspirit&v=${design.updatedAt.getTime()}` : null,
    },
  };
}
export type DesignView = Awaited<ReturnType<typeof designView>>;

/** where the picture of a variation that is only being looked at lies (one pair per design, overwritten at every look) */
export const tryKey = (organizationId: string, designId: string, hash: string, wide: boolean) => keys.design(organizationId, designId, `try-${hash}${wide ? "-wide" : ""}`);
/** what a look depends on: the design as it is stored now and the big words looked at (a look of an older state is never shown) */
const lookHash = (design: { id: string; updatedAt: Date }, leadHe: string | null, leadEn: string | null) => contentHashOf(JSON.stringify([design.id, design.updatedAt.getTime(), leadHe, leadEn]), "");

export const designEditSchema = z.discriminatedUnion("action", [
  /** only LOOK at the cover with other big words: nothing is saved, nothing is rendered for publication, nothing is synchronized */
  z.object({ action: z.literal("trylead"), leadHe: z.string().max(60).nullable(), leadEn: z.string().max(80).nullable() }),
  /** create a design for this book / lot (from the AI proposal when there is one) */
  z.object({ action: z.literal("create") }),
  /** the person's layout (validated) */
  z.object({ action: z.literal("plan"), plan: planSchema }),
  /** a new variation of the layout, without any AI call */
  z.object({ action: z.literal("variation"), family: z.enum([...DESIGN_FAMILIES, "plain"]).optional(), palette: z.enum(PALETTES).optional(), arrangement: z.string().optional() }),
  /** the AI looks at all the photos again and chooses pictures, cuts and arrangement (a paid call, in the background) */
  z.object({ action: z.literal("direct") }),
  /** the texts: each is shown only if the catalog text supports it */
  z.object({ action: z.literal("copy"), copy: designCopySchema, /** the picture the person has just looked at: the same words, so it is used at once instead of drawn again */ lookHash: z.string().regex(/^[a-f0-9]{8,64}$/).optional() }),
  z.object({ action: z.literal("reset") }),
  z.object({ action: z.literal("plain"), plain: z.boolean() }),
  z.object({ action: z.literal("render") }),
  z.object({ action: z.literal("preview") }),
]);
export type DesignEdit = z.infer<typeof designEditSchema>;

/** Looks at the cover with other big words: drawn for the screen only; the design is not touched and nothing is published. */
export async function tryLead(user: UserPrincipal, itemId: string, lotId: string | null, input: { leadHe: string | null; leadEn: string | null }) {
  ({ itemId, lotId } = await coverOwner(user.organizationId, itemId, lotId));
  const subject = await designSubject(user.organizationId, itemId, lotId);
  if (subject.houseId) assertHouse(user, subject.houseId);
  const design = await findDesign(user.organizationId, itemId, lotId);
  if (!design) throw notFound("העיצוב");
  const hash = lookHash(design, input.leadHe, input.leadEn);
  const urls = { leadHe: input.leadHe, hash, url: `/api/designs/${design.id}/image?kind=try&h=${hash}`, wideUrl: `/api/designs/${design.id}/image?kind=try&variant=bidspirit&h=${hash}` };
  // a look made before (by the page opening, or an earlier click) is there at once
  const regularKey = tryKey(design.organizationId, design.id, hash, false);
  const wideKey = tryKey(design.organizationId, design.id, hash, true);
  if ((await storage().exists(regularKey)) && (await storage().exists(wideKey))) return { tried: urls };
  const stored = copyOf(design, subject);
  const tried: ItemDesign = { ...design, copy: { ...stored, leadHe: input.leadHe, leadEn: input.leadEn, manual: [...new Set([...(stored.manual ?? []), "leadHe", "leadEn"])] } as unknown as ItemDesign["copy"] };
  const parts = await renderParts(tried, { brief: true });
  const branding = await brandingFor(parts.subject);
  const regular = await renderCover({ plan: parts.plan, copy: parts.verified.copy, pictures: parts.pictures, branding }, { scale: 1.5 });
  const wide = await renderCover({ plan: { ...parts.plan, profile: WIDE_PROFILE }, copy: parts.verified.copy, pictures: parts.pictures, branding }, { scale: 1.5 });
  // a look is only for the screen: a light picture arrives in a moment even on a phone (the full one is a few megabytes)
  const light = (png: Buffer) => sharp(png).webp({ quality: 88 }).toBuffer();
  await storage().putBuffer(regularKey, await light(regular.png), "image/webp");
  await storage().putBuffer(wideKey, await light(wide.png), "image/webp");
  return { tried: urls };
}

export async function editDesign(user: UserPrincipal, itemId: string, lotId: string | null, input: DesignEdit) {
  // a lot of one book: the edit is made on the book's cover, the same picture
  ({ itemId, lotId } = await coverOwner(user.organizationId, itemId, lotId));
  const subject = await designSubject(user.organizationId, itemId, lotId);
  if (subject.houseId) assertHouse(user, subject.houseId);
  // the cover says what the item is: nothing is made or changed before a person approved that
  if (!subject.approved) throw new AppError("CONFLICT", "תמונת השער נוצרת רק אחרי אישור פרטי הספר");
  const settings = (await getAiSettings(user.organizationId)).pipeline.design;
  let design = await findDesign(user.organizationId, itemId, lotId);
  if (input.action === "trylead") throw new AppError("VALIDATION", "זו תצוגה בלבד: tryLead");
  if (input.action === "create") {
    design ??= lotId ? await lotDesignFromBook(user.organizationId, itemId, lotId) : await upsertDesign(subject, { brief: null, copy: null, source: "AUTO" }, settings);
    if (!design) throw new AppError("CONFLICT", "אין תמונות מאומתות לעיצוב");
  }
  if (!design) throw notFound("העיצוב");
  const id = design.id;
  const changed = { status: design.finalKey ? "STALE" : "PREVIEW", error: null, updatedAt: new Date() } as const;
  let adopted: { regular: Buffer; wide: Buffer } | null = null;
  if (input.action === "direct") {
    const combined = subject.itemIds.length > 1;
    if (lotId && !combined) throw new AppError("CONFLICT", "בחירת התמונות מחדש נעשית בדף הספר");
    if (design.status === "PENDING") throw new AppError("CONFLICT", "העיצוב כבר בעבודה");
    await db.itemDesign.update({ where: { id }, data: { status: "PENDING", error: null, updatedAt: new Date() } });
    // a lot of several books is composed anew (services/lot-cover.ts), replacing also a layout a person arranged
    await enqueueJob({ organizationId: user.organizationId, type: "DESIGN_RENDER", payload: { designId: id, mode: combined ? "lot" : "direct", replace: true }, priority: PRIORITY.interactive, createdById: user.userId });
    await audit(user, { action: "design.direct", entityType: lotId ? "lot" : "inventory", entityId: lotId ?? itemId, inventoryItemId: itemId, lotId, data: { designId: id } });
    return designView(user, itemId, lotId);
  }
  if (input.action === "plan") {
    const known = new Set((await designPictures(user.organizationId, subject.itemIds)).map((p) => p.ref));
    if (planRefs(input.plan).some((r) => !known.has(r))) throw new AppError("VALIDATION", "העיצוב מפנה לתמונה שאינה שייכת לספר");
    // the other compositions kept beside the layout may still point at a photo that was deleted since (the object photos a
    // person tried and removed): they lose that picture, or go entirely when nothing is left, and never stop the save
    const alternatives = input.plan.alternatives.map((a) => ({ ...a, images: a.images.filter((i) => known.has(i.ref)) })).filter((a) => a.images.length > 0);
    const plan = { ...input.plan, alternatives };
    await db.itemDesign.update({ where: { id }, data: { plan: asJson(plan), planSource: "MANUAL", profile: plan.profile, plainChosen: false, ...changed } });
  } else if (input.action === "variation") {
    const pictures = await designPictures(user.organizationId, subject.itemIds);
    const current = planSchema.safeParse(design.plan);
    // "another variation" moves to another composition; asking for a family or palette keeps the pictures and their cuts
    const brief: PlanBrief | null = current.success ? variationBrief(current.data, !!(input.family || input.palette || input.arrangement)) : null;
    const shuffle = Math.floor(Date.now() / 1000) % 100_000;
    const plan = makePlan(pictures, brief, copyOf(design, subject), {
      seedKey: lotId ?? itemId,
      shuffle,
      history: current.success ? [current.data] : [],
      families: settings.families,
      languages: current.success ? current.data.languages : settings.languages,
      profile: current.success ? current.data.profile : settings.profile,
      branding: current.success ? current.data.branding : { strip: true, logo: subject.isAvot },
      force: { family: input.family, palette: input.palette, arrangement: input.arrangement && ALL_ARRANGEMENTS.includes(input.arrangement) ? input.arrangement : undefined },
    });
    await db.itemDesign.update({ where: { id }, data: { plan: asJson(plan), planSource: "MANUAL", plainChosen: false, ...changed } });
  } else if (input.action === "copy") {
    // a quote belongs to the value it was taken for: an edited value does not inherit it
    const before = copyOf(design, subject);
    const quotes = Object.fromEntries(Object.entries(input.copy.quotes).filter(([k]) => (before as unknown as Record<string, unknown>)[k] === (input.copy as unknown as Record<string, unknown>)[k]));
    const captions = Object.fromEntries(Object.entries(input.copy.captions).map(([k, c]) => [k, before.captions[k]?.he === c.he ? c : { ...c, quote: null }]));
    // the fields this save changed are the person's own words: they are shown as written (the server decides, never the screen)
    const manual = manualAfterEdit(before, input.copy);
    // the person has just looked at exactly this cover: that picture becomes the preview at once (the final one is drawn in the background)
    if (input.lookHash && design.status !== "BLOCKED" && input.lookHash === lookHash(design, input.copy.leadHe ?? null, input.copy.leadEn ?? null) && sameBesidesLead(before, input.copy)) {
      const [regular, wide] = await Promise.all([storage().getBuffer(tryKey(design.organizationId, id, input.lookHash, false)), storage().getBuffer(tryKey(design.organizationId, id, input.lookHash, true))]).catch(() => [null, null] as const);
      if (regular && wide) adopted = { regular: await sharp(regular).png().toBuffer(), wide: await sharp(wide).png().toBuffer() };
    }
    await db.itemDesign.update({ where: { id }, data: { copy: asJson({ ...input.copy, quotes, captions, manual }), planSource: "MANUAL", ...changed } });
  } else if (input.action === "reset") {
    if (!design.aiPlan) throw new AppError("CONFLICT", "אין הצעת AI לעיצוב הזה");
    const state = await db.itemAiState.findUnique({ where: { inventoryItemId: itemId }, select: { designCopy: true } });
    await db.itemDesign.update({ where: { id }, data: { plan: design.aiPlan as Prisma.InputJsonValue, planSource: "AI", copy: state?.designCopy ?? undefined, plainChosen: false, ...changed } });
  } else if (input.action === "plain") {
    await db.itemDesign.update({ where: { id }, data: { plainChosen: input.plain, ...changed } });
  } else if (input.action === "render") {
    if (!subject.approved) throw new AppError("CONFLICT", "תמונה סופית נוצרת רק אחרי אישור פרטי הספר");
    await enqueueRender(user.organizationId, id, user.userId);
    await audit(user, { action: "design.render_requested", entityType: lotId ? "lot" : "inventory", entityId: lotId ?? itemId, inventoryItemId: itemId, lotId, data: { designId: id } });
    return designView(user, itemId, lotId);
  }
  // saving an edit IS the production: the final pictures (the ordinary and the wide one for Bidspirit) are made in the
  // background at once, and what is on Bidspirit stays until they are ready
  if (["plan", "variation", "copy", "reset", "plain"].includes(input.action) && subject.approved) await enqueueRender(user.organizationId, id, user.userId);
  if (input.action !== "create") await audit(user, { action: `design.${input.action}`, entityType: lotId ? "lot" : "inventory", entityId: lotId ?? itemId, inventoryItemId: itemId, lotId, data: { designId: id } });
  // the change is shown at once (a screen-size render, about a second)
  try {
    if (adopted) await adoptPreview(id, adopted);
    else await renderPreview(id);
  } catch (err) {
    if (!(err instanceof RendererUnavailable)) throw err;
    await db.itemDesign.update({ where: { id }, data: { error: err.message } });
  }
  return designView(user, itemId, lotId);
}
