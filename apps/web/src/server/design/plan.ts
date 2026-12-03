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

export const ENGINE_VERSION = "avot-covers-2.3";

export const PALETTES = ["maroon", "navy", "bronze", "forest", "indigo", "burgundy", "espresso", "midnight", "ink", "ivory", "slate"] as const;
export type Palette = (typeof PALETTES)[number];
export const HE_FONTS = ["suez", "frank900", "frank400", "david700", "bellefair", "bonanova", "rashi"] as const;
export const EN_FONTS = ["playfair", "cormorant"] as const;

export const FAMILY_PALETTES: Record<DesignFamily, Palette[]> = {
  split: ["maroon", "navy", "bronze"],
  twotone: ["forest", "indigo", "burgundy"],
  dark: ["espresso", "midnight", "ink"],
  parchment: ["bronze", "maroon"],
  minimal: ["ivory", "slate"],
};
const FAMILY_HE_FONTS: Record<DesignFamily, (typeof HE_FONTS)[number][]> = {
  split: ["suez", "frank900", "david700"],
  twotone: ["frank900", "suez"],
  dark: ["bellefair", "frank400"],
  parchment: ["bellefair", "david700", "frank400"],
  minimal: ["frank400", "bellefair"],
};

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
export const PROFILES = ["bidspirit", "wide", "square"] as const;
export type Profile = (typeof PROFILES)[number];
/** layout units; the output is these x2 */
export const PROFILE_SIZE: Record<Profile, { w: number; h: number }> = { bidspirit: { w: 1000, h: 600 }, wide: { w: 1000, h: 563 }, square: { w: 1000, h: 1000 } };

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
  history?: Pick<DesignPlan, "family" | "palette" | "arrangement">[];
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
  // a cover that has a lot to say says it large in the text panel, with no ribbon, strip or seal
  const rich = !!copy.aboutHe || copy.points.length > 0 || copy.badges.length >= 2;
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
  const layoutFamily: DesignFamily = family === "plain" ? "minimal" : family;
  const palettes = FAMILY_PALETTES[layoutFamily].filter((p) => p !== last?.palette);
  const palette = opts.force?.palette ?? R.pick(palettes.length ? palettes : FAMILY_PALETTES[layoutFamily]);

  // a magnified close-up is not repeated as a main picture
  const magnifiers = b.magnify.filter((m) => known.has(m.ref)).slice(0, 2);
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
  const panelSide: "start" | "end" = R.chance(0.72) ? "start" : "end";
  const images = place(b, chosen);
  const alternatives = (family === "plain" ? [] : (b.alternatives ?? []))
    .map((c) => ({ c, list: pictureList(c) }))
    .filter((x) => x.list.length)
    .slice(0, 4)
    .map(({ c, list }) => ({ arrangement: arrangementOf(c, list), images: place(c, list) }));
  // corners that do not collide with each other or with a ribbon (top outer corner)
  const hasHook = !!copy.hookHe && family !== "plain";
  // a ribbon holds a few words only
  const ribbonWanted = hasHook && copy.hookHe!.length <= 28 && panelSide === "start" && (copy.badges.includes("TWO_WORKS") || copy.badges.includes("SET") || R.chance(0.35));
  // the top of a title page carries the name: close-ups sit at the bottom, a second or third one takes another corner
  const bottom = R.chance(0.5) ? (["bottom-outer", "bottom-inner"] as const) : (["bottom-inner", "bottom-outer"] as const);
  const corners: (typeof CORNERS)[number][] = [...bottom, ribbonWanted ? "top-inner" : "top-outer"];
  const mags = family === "plain" ? [] : magnifiers.map((m, i) => {
    const long = m.shape === "rect";
    return { ref: m.ref, shape: m.shape, corner: corners[i % corners.length]!, size: Number((long ? R.range(0.3, 0.36) : R.range(0.27, 0.34)).toFixed(3)), caption: !!copy.captions[m.ref.slice(2)], connector: magnifiers.length === 1 && R.chance(0.35), x: null, y: null };
  });
  const hook: DesignPlan["hook"] = !hasHook ? "none" : rich ? "kicker" : ribbonWanted ? "ribbon" : mags.some((m) => m.caption) ? "kicker" : R.chance(0.5) ? "strip" : "kicker";
  return planSchema.parse({
    version: 2,
    engine: ENGINE_VERSION,
    family,
    palette,
    heFont: rich ? R.pick(["bonanova", "bonanova", "frank900"] as const) : R.pick(FAMILY_HE_FONTS[layoutFamily]),
    enFont: layoutFamily === "twotone" ? "cormorant" : R.pick(EN_FONTS),
    yearScript: layoutFamily === "twotone" ? R.chance(0.6) : layoutFamily === "minimal" ? false : R.chance(0.2),
    panelSide,
    // a background paragraph and facts need a wider text panel
    panelWidth: Math.round(rich ? R.range(420, 440) : R.range(360, 420)),
    arrangement,
    images,
    alternatives,
    magnifiers: mags,
    badge: { show: copy.badges.length > 0 && hook !== "ribbon" && family !== "plain", where: rich || mags.length ? "panel" : R.pick(["image", "panel"] as const) },
    hook,
    emblemDivider: R.chance(0.35),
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
