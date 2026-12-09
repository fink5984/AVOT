/*
 * HOW a cover is composed (the layout plan), ported from the AVOT covers prototype (src/plan.js) and extended.
 *
 *  - Professional decisions (which pictures, which findings are magnified, which family) come from the AI's brief or a
 *    person - never from chance. A material finding is always shown.
 *  - Controlled variety (palette, arrangement, placements, decorations) is drawn from a seeded generator, so the same
 *    inputs give the same plan and neighbouring items of a sale do not look alike.
 *  - The plan holds placement only. Every text comes from the verified copy at render time (design/content.ts).
 * Pure: unit tested.
 */
import { z } from "zod";
import { MAGNIFIER_SHAPES, type DesignCopy } from "./types";
import { DESIGN_FAMILIES, type DesignFamily } from "../ai/pipeline-settings";

export const ENGINE_VERSION = "avot-covers-3.0";

/* one house style, told apart from book to book by its colours, faces, the side of the text and the pictures. The other
   names are kept so designs stored before it are still read (drawn in the nearest house colour / face). */
export const PALETTES = ["maroon", "navy", "green", "tobacco", "charcoal", "petrol", "plum", "olive", "steel", "brick", "bronze", "forest", "indigo", "burgundy", "espresso", "midnight", "ink", "ivory", "slate"] as const;
export type Palette = (typeof PALETTES)[number];
export const HE_FONTS = ["frank900", "noto900", "bona700", "amatic", "gveret", "doodle", "gold", "relief", "outline", "suez", "frank400", "david700", "bellefair", "bonanova", "rashi"] as const;
export const EN_FONTS = ["cormorant", "bodoni", "cinzel", "garamond", "playfair"] as const;
export const SCRIPT_FONTS = ["pinyon", "greatvibes"] as const;
/** the faces of the small lines, and the ornament under them */
export const SUB_FONTS = ["bellefair", "david", "frank", "noto", "bonasc"] as const;
export const SUB_EN_FONTS = ["garamond", "cormorant", "playfair", "cinzel"] as const;
export const ORNAMENTS = ["diamond", "flanked", "double"] as const;

export const HOUSE_PALETTES = ["green", "navy", "maroon", "tobacco", "charcoal", "petrol", "plum", "olive", "steel", "brick"] as const;
// (Cardo was tried and dropped: its bold has only a few bold Hebrew letters)
/** the looks of the title: faces, and finishes (gold, relief, outline) on faces */
export const HOUSE_HE = ["frank900", "noto900", "bona700", "amatic", "gveret", "doodle", "gold", "relief", "outline"] as const;
const HOUSE_EN = ["cormorant", "bodoni", "cinzel", "garamond"] as const;

/** by the number of pictures; the first picture of a plan lies in front */
export const ARRANGEMENTS: Record<number, string[]> = {
  1: ["hero", "bleed", "elegant"],
  2: ["overlap", "side", "bigsmall", "behind", "stairs"],
  3: ["fan", "cascade", "heroPair", "pile"],
  4: ["grid", "heroTrio", "spreadFan"],
  5: ["collage", "heroQuad"],
};
/** for pictures cut to a page or a detail (upright pages): as large as the space allows */
export const PAGE_ARRANGEMENTS: Record<number, string[]> = {
  1: ["hero", "elegant"],
  2: ["pagesPair", "behind", "stairs"],
  3: ["pagesStack", "pile", "fan"],
  4: ["heroTrio", "spreadFan"],
  5: ["heroQuad", "collage"],
};
export const ALL_ARRANGEMENTS = [...new Set([...Object.values(ARRANGEMENTS).flat(), ...Object.values(PAGE_ARRANGEMENTS).flat()])];
export const arrangementFits = (a: string, count: number) => !!ARRANGEMENTS[count]?.includes(a) || !!PAGE_ARRANGEMENTS[count]?.includes(a);
/** quad: the page's four corners, when it lies tilted - it is then straightened */
const boxSchema = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0.05).max(1), h: z.number().min(0.05).max(1), quad: z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])).length(4).nullish() });
export type PictureBox = z.infer<typeof boxSchema>;
export const CORNERS = ["bottom-outer", "bottom-inner", "top-outer", "top-inner"] as const;
export const PROFILES = ["bidspirit", "bidspirit_large", "wide", "square"] as const;
export type Profile = (typeof PROFILES)[number];
/** layout units; the output is these x2 */
export const PROFILE_SIZE: Record<Profile, { w: number; h: number }> = { bidspirit: { w: 1000, h: 600 }, bidspirit_large: { w: 1000, h: 370 }, wide: { w: 1000, h: 563 }, square: { w: 1000, h: 1000 } };
/**
 * A lot shown large on Bidspirit: a picture box of 594x220 on a computer (2.7:1) and about 1.5:1 on a phone, so the wide cover
 * is 2.7:1 (the picture box of a computer; a phone is limited by the width, so it is full there too). The platform lays its blue price badge over the top fifth on a computer and the heart / note icons over the top
 * corner on a phone: no text sits up there. The text panel is narrower than on the ordinary cover.
 */
/**
 * The Bidspirit covers carry no lot number: the platform prints it above the picture, and a number drawn into the image would
 * be wrong after every move of a lot (and make every move a new picture to send).
 */
export const profileShowsLotNumber = (profile: Profile) => profile !== "bidspirit" && profile !== "bidspirit_large";
export const PROFILE_PANEL: Partial<Record<Profile, number>> = { bidspirit_large: 474 };

/** a picture of the plan: a photo ("a:<assetId>") or a close-up ("c:<cropId>") of the same book(s) */
export const pictureRef = z.string().regex(/^[ac]:[0-9a-f-]{36}$/i);

const num = (min: number, max: number) => z.number().finite().min(min).max(max);

export const planImageSchema = z.object({ ref: pictureRef, rot: num(-20, 20), scale: num(0.4, 1.6), jx: num(-0.5, 0.5), jy: num(-0.5, 0.5), hidden: z.boolean().default(false), /** show only this area of the photo (a title page without the page facing it) */ box: boxSchema.nullable().default(null) });
export const magnifierSchema = z.object({
  ref: pictureRef,
  shape: z.enum(MAGNIFIER_SHAPES),
  corner: z.enum(CORNERS),
  size: num(0.18, 0.6),
  caption: z.boolean().default(true),
  connector: z.boolean().default(false),
  /** manual position (relative to the image zone); null = the corner */
  x: num(0, 1).nullable().default(null),
  y: num(0, 1).nullable().default(null),
});

export const planSchema = z.object({
  version: z.literal(2),
  engine: z.string().max(40),
  family: z.enum([...DESIGN_FAMILIES, "plain"]),
  palette: z.enum(PALETTES),
  heFont: z.enum(HE_FONTS),
  enFont: z.enum(EN_FONTS),
  script: z.enum(SCRIPT_FONTS).default("pinyon"),
  subFont: z.enum(SUB_FONTS).default("frank"),
  subEnFont: z.enum(SUB_EN_FONTS).default("garamond"),
  ornament: z.enum(ORNAMENTS).default("diamond"),
  yearScript: z.boolean(),
  panelSide: z.enum(["start", "end"]),
  panelWidth: num(300, 460),
  arrangement: z.string().refine((a) => ALL_ARRANGEMENTS.includes(a), "פריסה לא מוכרת"),
  images: z.array(planImageSchema).min(1).max(5),
  /** other good compositions of the same book (other pictures, number, arrangement): "another variation" moves among them */
  alternatives: z.array(z.object({ arrangement: z.string().max(40), images: z.array(planImageSchema).min(1).max(5) })).max(4).default([]),
  magnifiers: z.array(magnifierSchema).max(3).default([]),
  badge: z.object({ show: z.boolean(), where: z.enum(["image", "panel"]) }),
  hook: z.enum(["ribbon", "strip", "kicker", "none"]),
  emblemDivider: z.boolean(),
  bgPageRef: pictureRef.nullable().default(null),
  languages: z.enum(["he", "he_en"]),
  branding: z.object({ strip: z.boolean(), logo: z.boolean() }),
  show: z.object({ subtitle: z.boolean(), author: z.boolean(), placeYear: z.boolean(), about: z.boolean().default(true) }).default({ subtitle: true, author: true, placeYear: true, about: true }),
  profile: z.enum(PROFILES),
  seed: z.number().int(),
  reason: z.string().max(600).nullable().default(null),
});
export type DesignPlan = z.infer<typeof planSchema>;

/* ───────────── deterministic random (as in the prototype) ───────────── */

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const range = (lo: number, hi: number) => lo + (hi - lo) * next();
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;
  const chance = (p: number) => next() < p;
  return { next, range, pick, chance };
}

/* ───────────── the plan ───────────── */

export interface PlanPicture {
  ref: string;
  /** cover | title_page | spread | inner_page | other ... */
  role: string | null;
  isCrop: boolean;
  /** a close-up: the photo it was cut from */
  sourceRef?: string;
}

/** Which pictures stand on the cover, how they are cut and how they lie. */
export interface PlanComposition {
  /** most important first */
  main: string[];
  /** by picture ref: the area of the photo to show */
  boxes?: Record<string, PictureBox>;
  arrangement?: string | null;
  /** by picture ref: how much it leans, in degrees */
  tilts?: Record<string, number>;
}

export interface PlanBrief extends PlanComposition {
  family?: DesignFamily | "plain" | null;
  magnify: { ref: string; shape: (typeof MAGNIFIER_SHAPES)[number] }[];
  reason?: string | null;
  alternatives?: PlanComposition[];
}

export interface PlanOptions {
  seedKey: string;
  shuffle?: number;
  /** plans of the neighbouring items of the sale, most recent last */
  history?: (Pick<DesignPlan, "family" | "palette" | "arrangement"> & Partial<Pick<DesignPlan, "heFont" | "enFont" | "subFont" | "subEnFont" | "panelSide">>)[];
  families?: DesignFamily[];
  languages?: "he" | "he_en";
  profile?: Profile;
  branding?: { strip: boolean; logo: boolean };
  force?: { family?: DesignFamily | "plain"; palette?: Palette; arrangement?: string };
}

const ROLE_ORDER = ["title_page", "spread", "cover", "binding", "document", "colophon", "inner_page", "illustration", "other"];

/** Without a brief: the title page first, the cover, then representative pages. */
export function defaultBrief(pictures: PlanPicture[]): PlanBrief {
  const rank = (p: PlanPicture) => {
    const i = ROLE_ORDER.indexOf(p.role ?? "other");
    return i < 0 ? ROLE_ORDER.length : i;
  };
  const photos = pictures.filter((p) => !p.isCrop).sort((a, b) => rank(a) - rank(b));
  const crops = pictures.filter((p) => p.isCrop);
  return { main: photos.slice(0, 2).map((p) => p.ref), magnify: crops.filter((c) => ["signature", "stamp", "dedication", "gloss"].includes(c.role ?? "")).slice(0, 1).map((c) => ({ ref: c.ref, shape: "oval" as const })) };
}

export function makePlan(pictures: PlanPicture[], brief: PlanBrief | null, copy: DesignCopy, opts: PlanOptions): DesignPlan {
  if (!pictures.length) throw new Error("no pictures for a design");
  const seed = hashStr(`${opts.seedKey}|${opts.shuffle ?? 0}`);
  const R = rng(seed);
  const known = new Map(pictures.map((p) => [p.ref, p]));
  const b = brief ?? defaultBrief(pictures);
  const families = (opts.families?.length ? opts.families : [...DESIGN_FAMILIES]) as DesignFamily[];
  const history = opts.history ?? [];
  const last = history[history.length - 1];
  // a page for the faded background: never one that carries a finding shown on the cover
  const featured = new Set([...(brief?.main ?? []), ...pictures.filter((p) => p.isCrop && p.sourceRef).map((p) => p.sourceRef!)]);
  const textPage = pictures.find((p) => p.role === "inner_page" && !p.isCrop && !featured.has(p.ref)) ?? null;

  let family: DesignFamily | "plain" = opts.force?.family ?? b.family ?? "split";
  if (!opts.force?.family) {
    // without a brief, or on "another variation", vary the family; never the same as the neighbour
    if (!b.family || opts.shuffle) {
      const candidates = families.filter((f) => f !== "parchment" || textPage).filter((f) => f !== last?.family);
      family = candidates.length ? R.pick(candidates) : families[0]!;
    }
    if (family !== "plain" && !families.includes(family)) family = families[0]!;
    if (family === "parchment" && !textPage) family = families.includes("split") ? "split" : families[0]!;
  }
  // never the colour or the faces of the neighbouring item
  const other = <T,>(all: readonly T[], taken: T | undefined) => R.pick(all.filter((x) => x !== taken));
  const palette = opts.force?.palette ?? other<Palette>(HOUSE_PALETTES, last?.palette);

  // a magnified close-up is not repeated as a main picture
  // one detail is magnified: two compete with each other and with the title
  const magnifiers = b.magnify.filter((m) => known.has(m.ref)).slice(0, 1);
  const magnified = new Set(magnifiers.map((m) => m.ref));

  // as many pictures as the composition names (1-5): the number is a decision, never a template
  const pictureList = (c: PlanComposition) => {
    let list = [...new Set(c.main)].filter((r) => known.has(r)).slice(0, 5);
    const withoutDuplicates = list.filter((r) => !magnified.has(r));
    if (withoutDuplicates.length) list = withoutDuplicates;
    return family === "plain" ? list.slice(0, 1) : list;
  };
  const place = (c: PlanComposition, list: string[]) => {
    const boxes = family === "plain" ? {} : (c.boxes ?? {});
    return list.map((ref) => {
      const tilt = c.tilts?.[ref];
      const rot = Number(R.range(-5, 5).toFixed(1));
      return { ref, rot: tilt === undefined ? rot : Math.max(-12, Math.min(12, tilt)), scale: Number(R.range(0.93, 1.05).toFixed(3)), jx: Number(R.range(-0.025, 0.025).toFixed(3)), jy: Number(R.range(-0.025, 0.025).toFixed(3)), hidden: false, box: boxes[ref] ?? null };
    });
  };
  const arrangementOf = (c: PlanComposition, list: string[]) => {
    if (c.arrangement && arrangementFits(c.arrangement, list.length)) return c.arrangement;
    const all = (family !== "plain" && list.some((r) => c.boxes?.[r]) ? PAGE_ARRANGEMENTS : ARRANGEMENTS)[list.length]!;
    const options = all.filter((a) => a !== last?.arrangement);
    return R.pick(options.length ? options : all);
  };

  let chosen = pictureList(b);
  if (!chosen.length) chosen = pictureList({ main: defaultBrief(pictures).main.slice(0, 2) });
  if (!chosen.length) chosen = [pictures[0]!.ref];

  const arrangement = opts.force?.arrangement ?? arrangementOf(b, chosen);
  // the text changes sides from one item to the next; with no neighbour it is drawn by lot
  const drawn: "start" | "end" = R.chance(0.5) ? "start" : "end";
  const panelSide: "start" | "end" = last?.panelSide ? (last.panelSide === "start" ? "end" : "start") : drawn;
  const images = place(b, chosen);
  const alternatives = (family === "plain" ? [] : (b.alternatives ?? []))
    .map((c) => ({ c, list: pictureList(c) }))
    .filter((x) => x.list.length)
    .slice(0, 4)
    .map(({ c, list }) => ({ arrangement: arrangementOf(c, list), images: place(c, list) }));
  // the line above the title
  const hasHook = !!copy.hookHe && family !== "plain";
  // the top of a title page carries the name: close-ups sit at the bottom, a second or third one takes another corner
  const bottom = R.chance(0.5) ? (["bottom-outer", "bottom-inner"] as const) : (["bottom-inner", "bottom-outer"] as const);
  const corners: (typeof CORNERS)[number][] = [...bottom, "top-outer"];
  const mags = family === "plain" ? [] : magnifiers.map((m, i) => {
    const long = m.shape === "rect";
    return { ref: m.ref, shape: m.shape, corner: corners[i % corners.length]!, size: Number((long ? R.range(0.3, 0.36) : R.range(0.27, 0.34)).toFixed(3)), caption: false, connector: false, x: null, y: null };
  });
  const hook: DesignPlan["hook"] = hasHook ? "kicker" : "none";
  return planSchema.parse({
    version: 2,
    engine: ENGINE_VERSION,
    family,
    palette,
    heFont: other<(typeof HE_FONTS)[number]>(HOUSE_HE, last?.heFont),
    enFont: other<(typeof EN_FONTS)[number]>(HOUSE_EN, last?.enFont),
    script: R.pick(SCRIPT_FONTS),
    subFont: other<(typeof SUB_FONTS)[number]>(SUB_FONTS, last?.subFont),
    subEnFont: other<(typeof SUB_EN_FONTS)[number]>(SUB_EN_FONTS, last?.subEnFont),
    ornament: R.pick(ORNAMENTS),
    yearScript: true,
    panelSide,
    panelWidth: 410,
    arrangement,
    images,
    alternatives,
    magnifiers: mags,
    badge: { show: family !== "plain", where: "image" },
    hook,
    emblemDivider: false,
    // an empty backdrop looks bare: a faded page of the book lies behind the pictures
    bgPageRef: textPage && family !== "plain" ? textPage.ref : null,
    languages: opts.languages ?? "he_en",
    branding: opts.branding ?? { strip: true, logo: true },
    show: { subtitle: true, author: true, placeYear: true, about: true },
    profile: opts.profile ?? "bidspirit",
    seed,
    reason: b.reason?.slice(0, 600) ?? null,
  });
}

/**
 * What "another variation" composes from: the next stored composition (the current one goes to the end of the line), so
 * the number of pictures changes too. `keep`: the same pictures and cuts (another family or palette was asked for).
 */
export function variationBrief(plan: DesignPlan, keep: boolean): PlanBrief {
  const composition = (c: { arrangement: string; images: DesignPlan["images"] }, fixed: boolean): PlanComposition => ({
    main: c.images.map((i) => i.ref),
    boxes: Object.fromEntries(c.images.flatMap((i) => (i.box ? [[i.ref, i.box]] : []))),
    arrangement: fixed ? c.arrangement : null,
  });
  const current = { arrangement: plan.arrangement, images: plan.images };
  const [next, ...rest] = keep ? [] : plan.alternatives;
  return {
    // without stored compositions: the same pictures, laid out differently
    ...(next ? composition(next, true) : composition(current, keep)),
    family: plan.family,
    magnify: plan.magnifiers.map((m) => ({ ref: m.ref, shape: m.shape })),
    reason: plan.reason,
    alternatives: next ? [...rest, current].map((c) => composition(c, true)) : plan.alternatives.map((c) => composition(c, true)),
  };
}

/** Every picture a plan draws (for loading and for checking that they belong to the book). */
export function planRefs(plan: DesignPlan): string[] {
  return [...new Set([...plan.images.map((i) => i.ref), ...plan.magnifiers.map((m) => m.ref), ...(plan.bgPageRef ? [plan.bgPageRef] : [])])];
}
