/*
 * Shared types of the cover design: the texts a design shows (always checked against the catalog text) and the fixed
 * vocabulary of badges. Pure.
 */
import { z } from "zod";

export const BADGE_CODES = ["FIRST_EDITION", "SIGNATURE", "DEDICATION", "GLOSSES", "STAMP", "MANUSCRIPT", "RARE", "ERETZ_ISRAEL", "TWO_WORKS", "SET"] as const;
export type BadgeCode = (typeof BADGE_CODES)[number];

/** labels are fixed in code: a design never shows a free claim */
export const BADGE_LABEL: Record<BadgeCode, { he: string; en: string }> = {
  FIRST_EDITION: { he: "דפוס ראשון", en: "first edition" },
  SIGNATURE: { he: "חתימה", en: "signed" },
  DEDICATION: { he: "הקדשה", en: "inscribed" },
  GLOSSES: { he: "הגהות בכתב יד", en: "manuscript glosses" },
  STAMP: { he: "חותמת בעלות", en: "owner's stamp" },
  MANUSCRIPT: { he: "כתב יד", en: "manuscript" },
  RARE: { he: "נדיר", en: "rare" },
  ERETZ_ISRAEL: { he: "דפוס ארץ ישראל", en: "printed in Eretz Israel" },
  TWO_WORKS: { he: "2 חיבורים בכרך", en: "two in one" },
  SET: { he: "סט", en: "set" },
};

export const MAGNIFIER_SHAPES = ["circle", "oval", "rect"] as const;
export type MagnifierShape = (typeof MAGNIFIER_SHAPES)[number];

const t = (max: number) => z.string().max(max).nullable().optional().transform((v) => (v?.trim() ? v.trim() : null));

export const designCopySchema = z.object({
  titleHe: z.string().max(200),
  subtitleHe: t(200),
  titleEn: t(200),
  subtitleEn: t(200),
  authorHe: t(160),
  placeHe: t(80),
  placeEn: t(80),
  yearHe: t(60),
  yearEn: t(40),
  hookHe: t(120),
  hookEn: t(120),
  /** the BIG words of the cover: what draws a collector in (not always the name of the book); the name is then the line under it */
  leadHe: t(60),
  leadEn: t(80),
  /** the alternatives prepared with the first one (each with its English and the passage it rests on) */
  /** the approved text the options were made for (they are made again when it changes) */
  leadsHash: z.string().max(60).nullable().optional(),
  leadOptions: z.array(z.object({ he: z.string().max(60), en: z.string().max(80).nullable().default(null), quote: z.string().max(400).nullable().default(null) })).max(4).optional(),
  /** a short background paragraph about the item */
  aboutHe: t(340),
  /** the points list the works bound together in one volume */
  multiWork: z.boolean().default(false),
  /** "four books in one volume": written by the verification from the verified list, never by a model */
  volumeHe: t(60),
  /** short facts, e.g. one line per work of a volume; each with the passage it was taken from */
  points: z.array(z.object({ he: z.string().max(90), quote: z.string().max(400).nullable().default(null) })).max(5).default([]),
  badges: z.array(z.enum(BADGE_CODES)).max(4).default([]),
  /** verbatim passages of the catalog text each value was taken from */
  quotes: z.record(z.string(), z.string().max(400)).default({}),
  /** the fields a person wrote or changed by hand: shown as written, not checked against the catalog text (it is the person who vouches for them) */
  manual: z.array(z.string()).max(30).optional(),
  /** caption under a close-up, by crop key / crop id */
  captions: z.record(z.string(), z.object({ he: z.string().max(120), en: z.string().max(120).nullable().default(null), quote: z.string().max(400).nullable().default(null) })).default({}),
});
export type DesignCopy = z.infer<typeof designCopySchema>;

export const emptyCopy = (titleHe: string): DesignCopy => ({ titleHe, leadHe: null, leadEn: null, subtitleHe: null, titleEn: null, subtitleEn: null, authorHe: null, placeHe: null, placeEn: null, yearHe: null, yearEn: null, hookHe: null, hookEn: null, aboutHe: null, multiWork: false, volumeHe: null, points: [], badges: [], quotes: {}, captions: {} });
