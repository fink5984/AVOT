/*
 * (plan + verified texts + pictures) -> one self-contained HTML page in the HOUSE STYLE: a text panel in two halves
 * (Hebrew above on cream, English below on a deep colour), very few words set very large, and big pictures of the item.
 * One style; books differ by colour, faces, the side of the panel, and what the pictures are and how they lie.
 *
 * What the panel says: a short line above, the title, one line under it; the same in English, the place and year in a
 * script face. One red seal at most (handwritten glosses, first edition, several works in a volume, Eretz Israel
 * printing). Nothing else.
 *
 * Safety: every text is escaped; every colour, font and layout comes from the lists below; every asset is embedded as
 * a data: URI; the page carries a Content-Security-Policy that allows nothing else. No script in the page.
 * Pure (no files, no network): unit tested. render.ts turns it into pixels.
 */
import { BADGE_LABEL, type DesignCopy } from "./types";
import { PROFILE_PANEL, PROFILE_SIZE, profileShowsLotNumber, type DesignPlan, type Palette } from "./plan";

export interface EmbeddedPicture {
  /** data:image/...;base64 */
  uri: string;
  width: number;
  height: number;
  /** average paper colour, behind a close-up that is shown whole */
  paper: string;
  isCrop: boolean;
  /** for a close-up: where it was cut from its source photo (relative) */
  sourceRef?: string | null;
  box?: { x: number; y: number; w: number; h: number } | null;
  /** a close-up cut with room around its area (the area sits inside the inscribed ellipse): it may fill the whole shape */
  padded?: boolean;
}

export interface Branding {
  houseName: string;
  /** the Avot marks are used only for the Avot house */
  marks: { gold: string; dark: string; logo: string } | null;
  lotNumber: number | null;
}

export interface BuildInput {
  plan: DesignPlan;
  copy: DesignCopy;
  pictures: Map<string, EmbeddedPicture>;
  branding: Branding;
  fontsCss: string;
}

interface Theme {
  dark: string;
  dark2: string;
  ink: string;
  accent: string;
  gold: string;
  cream: string;
  light: string;
}
const GREEN: Theme = { dark: "#223b34", dark2: "#172a25", ink: "#1f3d33", accent: "#6f7f6a", gold: "#dcb46a", cream: "#f3ead6", light: "#e9dfc6" };
const NAVY: Theme = { dark: "#1d2a44", dark2: "#131c30", ink: "#1b2a4a", accent: "#8a6a3a", gold: "#d9b878", cream: "#f3ecdd", light: "#e9e0cc" };
const MAROON: Theme = { dark: "#3a1218", dark2: "#2a0c11", ink: "#4a1620", accent: "#8a6a2f", gold: "#e0bd6e", cream: "#f5eddc", light: "#efe3cc" };
const TOBACCO: Theme = { dark: "#43301f", dark2: "#2c1f13", ink: "#3d2a18", accent: "#8c6b3f", gold: "#e2c183", cream: "#f6eedc", light: "#ecdfc4" };
const CHARCOAL: Theme = { dark: "#2b2b2f", dark2: "#18181b", ink: "#232326", accent: "#8a713d", gold: "#d8b872", cream: "#f2eee4", light: "#e8e2d4" };
const PETROL: Theme = { dark: "#154550", dark2: "#0c2e36", ink: "#11404a", accent: "#8b6f3c", gold: "#e0c17c", cream: "#f2ecdc", light: "#e7dfca" };
const PLUM: Theme = { dark: "#432445", dark2: "#2b162d", ink: "#3f1f42", accent: "#8a6a3c", gold: "#dfbd7a", cream: "#f4ecdf", light: "#eae0cf" };
const OLIVE: Theme = { dark: "#47482a", dark2: "#30311a", ink: "#3d3e1f", accent: "#8a6f35", gold: "#e3c880", cream: "#f3edd9", light: "#e9e1c6" };
const STEEL: Theme = { dark: "#364b61", dark2: "#223141", ink: "#2b3f55", accent: "#8a6c3d", gold: "#e2c387", cream: "#f2eee5", light: "#e7e2d6" };
const BRICK: Theme = { dark: "#70311f", dark2: "#4b1f13", ink: "#652a19", accent: "#8a6a30", gold: "#ecca84", cream: "#f5ecdb", light: "#ecdfc6" };
/** designs stored with an earlier palette are drawn in the nearest house colour */
export const THEMES: Record<Palette, Theme> = { green: GREEN, navy: NAVY, maroon: MAROON, tobacco: TOBACCO, charcoal: CHARCOAL, petrol: PETROL, plum: PLUM, olive: OLIVE, steel: STEEL, brick: BRICK, forest: GREEN, ivory: GREEN, indigo: NAVY, midnight: NAVY, ink: NAVY, slate: NAVY, burgundy: MAROON, bronze: TOBACCO, espresso: TOBACCO };

interface TitleLook {
  /** the face of the small lines */
  fam: string;
  w: number;
  sub: number;
  /** the title's own face when it differs from the small lines */
  title?: string;
  /** the size the title is first tried at (condensed faces start larger) */
  size?: number;
  /** a finish on the letters of the title */
  finish?: (t: Theme) => string;
}
const FRANK: TitleLook = { fam: "'Frank Ruhl Libre', serif", w: 900, sub: 500 };
const HE: Record<DesignPlan["heFont"], TitleLook> = {
  frank900: FRANK,
  noto900: { fam: "'Noto Serif Hebrew', serif", w: 900, sub: 500 },
  bona700: { fam: "'Bona Nova', 'Frank Ruhl Libre', serif", w: 700, sub: 700 },
  amatic: { ...FRANK, title: "'Amatic SC', 'Frank Ruhl Libre', serif", w: 700, size: 124 },
  gveret: { ...FRANK, title: "'Gveret Levin', 'Frank Ruhl Libre', serif", w: 400, size: 74, finish: () => "padding-bottom:7px" },
  doodle: { ...FRANK, title: "'Rubik Doodle Shadow', 'Frank Ruhl Libre', serif", w: 400 },
  // polished gold: bands of light and shade across the letters
  gold: { ...FRANK, finish: () => "background:linear-gradient(180deg,#7a5418 8%,#c79b45 38%,#f1d98e 50%,#a97c2c 66%,#5f4010 94%);-webkit-background-clip:text;background-clip:text;color:transparent;padding-bottom:2px;filter:drop-shadow(0 1px 0 rgba(60,35,5,0.45))" },
  relief: { ...FRANK, title: "'Suez One', 'Frank Ruhl Libre', serif", w: 400, finish: () => "text-shadow:0 1px 0 #fff8e6,0 2px 0 #d9b25c,0 3px 0 #b8892f,0 5px 8px rgba(60,30,5,0.35)" },
  outline: { ...FRANK, title: "'Bona Nova', 'Frank Ruhl Libre', serif", w: 700, size: 84, finish: (t) => `color:transparent;-webkit-text-stroke:1.8px ${t.ink}` },
  suez: FRANK,
  frank400: FRANK,
  david700: FRANK,
  bellefair: FRANK,
  bonanova: { fam: "'Bona Nova', 'Frank Ruhl Libre', serif", w: 700, sub: 700 },
  rashi: FRANK,
};
const CORMORANT = { fam: "'Cormorant Garamond', serif", w: 600 };
const EN: Record<DesignPlan["enFont"], { fam: string; w: number }> = {
  cormorant: CORMORANT,
  bodoni: { fam: "'Bodoni Moda', serif", w: 700 },
  cinzel: { fam: "'Cinzel', serif", w: 600 },
  garamond: { fam: "'EB Garamond', serif", w: 600 },
  playfair: CORMORANT,
};
/** small lines: faces that stay easy to read, each with its own colour; k = size correction so they look alike */
const SUB: Record<DesignPlan["subFont"], { fam: string; w: number; k: number }> = {
  bellefair: { fam: "'Bellefair', serif", w: 400, k: 1.12 },
  david: { fam: "'David Libre', serif", w: 700, k: 1.04 },
  frank: { fam: "'Frank Ruhl Libre', serif", w: 500, k: 1 },
  noto: { fam: "'Noto Serif Hebrew', serif", w: 500, k: 0.93 },
  bonasc: { fam: "'Bona Nova SC', 'Frank Ruhl Libre', serif", w: 700, k: 0.98 },
};
const SUB_EN: Record<DesignPlan["subEnFont"], { fam: string; w: number; italic: boolean; k: number }> = {
  garamond: { fam: "'EB Garamond', 'Cormorant Garamond', serif", w: 600, italic: false, k: 1 },
  cormorant: { fam: "'Cormorant Garamond', serif", w: 500, italic: true, k: 1.12 },
  playfair: { fam: "'Playfair Display', serif", w: 400, italic: true, k: 0.95 },
  cinzel: { fam: "'Cinzel', serif", w: 600, italic: false, k: 0.84 },
};
const SCRIPT: Record<DesignPlan["script"], string> = { pinyon: "'Pinyon Script', cursive", greatvibes: "'Great Vibes', cursive" };

type Slot = { u: number; v: number; mw: number; mh: number; rot?: number };
const ARR: Record<string, Slot[]> = {
  hero: [{ u: 0.5, v: 0.5, mw: 0.92, mh: 0.9 }],
  bleed: [{ u: 0.44, v: 0.52, mw: 1.08, mh: 1.0 }],
  elegant: [{ u: 0.5, v: 0.48, mw: 0.72, mh: 0.74 }],
  overlap: [{ u: 0.34, v: 0.44, mw: 0.6, mh: 0.82, rot: -5 }, { u: 0.66, v: 0.57, mw: 0.64, mh: 0.76, rot: 3 }],
  side: [{ u: 0.26, v: 0.5, mw: 0.47, mh: 0.86 }, { u: 0.74, v: 0.5, mw: 0.47, mh: 0.86 }],
  bigsmall: [{ u: 0.4, v: 0.48, mw: 0.74, mh: 0.86 }, { u: 0.8, v: 0.73, mw: 0.38, mh: 0.46, rot: 5 }],
  fan: [{ u: 0.5, v: 0.47, mw: 0.52, mh: 0.8, rot: 0 }, { u: 0.25, v: 0.52, mw: 0.46, mh: 0.74, rot: -8 }, { u: 0.75, v: 0.52, mw: 0.46, mh: 0.74, rot: 8 }],
  cascade: [{ u: 0.3, v: 0.34, mw: 0.52, mh: 0.6 }, { u: 0.5, v: 0.52, mw: 0.52, mh: 0.6 }, { u: 0.7, v: 0.68, mw: 0.52, mh: 0.6 }],
  heroPair: [{ u: 0.38, v: 0.5, mw: 0.68, mh: 0.84 }, { u: 0.82, v: 0.27, mw: 0.32, mh: 0.42, rot: 4 }, { u: 0.82, v: 0.74, mw: 0.32, mh: 0.42, rot: -4 }],
  pagesPair: [{ u: 0.3, v: 0.5, mw: 0.6, mh: 0.98, rot: -2 }, { u: 0.72, v: 0.52, mw: 0.56, mh: 0.92, rot: 2.5 }],
  pagesStack: [{ u: 0.34, v: 0.5, mw: 0.66, mh: 0.99, rot: -1.5 }, { u: 0.79, v: 0.27, mw: 0.44, mh: 0.52, rot: 3 }, { u: 0.78, v: 0.74, mw: 0.44, mh: 0.52, rot: -2.5 }],
  grid: [{ u: 0.27, v: 0.27, mw: 0.46, mh: 0.46 }, { u: 0.73, v: 0.27, mw: 0.46, mh: 0.46 }, { u: 0.27, v: 0.74, mw: 0.46, mh: 0.46 }, { u: 0.73, v: 0.74, mw: 0.46, mh: 0.46 }],
  collage: [{ u: 0.5, v: 0.5, mw: 0.48, mh: 0.86 }, { u: 0.2, v: 0.3, mw: 0.36, mh: 0.55, rot: -4 }, { u: 0.8, v: 0.3, mw: 0.36, mh: 0.55, rot: 4 }, { u: 0.2, v: 0.74, mw: 0.34, mh: 0.46, rot: 3 }, { u: 0.8, v: 0.74, mw: 0.34, mh: 0.46, rot: -3 }],
  // the first in front, the second leaning out from behind it
  behind: [{ u: 0.4, v: 0.54, mw: 0.68, mh: 0.9, rot: -2 }, { u: 0.7, v: 0.43, mw: 0.56, mh: 0.8, rot: 8 }],
  stairs: [{ u: 0.37, v: 0.42, mw: 0.72, mh: 0.8, rot: 4 }, { u: 0.7, v: 0.63, mw: 0.52, mh: 0.7, rot: -3.5 }],
  // one over the other, each turned its own way
  pile: [{ u: 0.5, v: 0.56, mw: 0.62, mh: 0.84, rot: -2 }, { u: 0.7, v: 0.43, mw: 0.52, mh: 0.72, rot: 9 }, { u: 0.3, v: 0.42, mw: 0.52, mh: 0.72, rot: -11 }],
  heroTrio: [{ u: 0.36, v: 0.5, mw: 0.66, mh: 0.9 }, { u: 0.83, v: 0.19, mw: 0.3, mh: 0.32, rot: 4 }, { u: 0.8, v: 0.5, mw: 0.3, mh: 0.32, rot: -3 }, { u: 0.83, v: 0.81, mw: 0.3, mh: 0.32, rot: 3 }],
  spreadFan: [{ u: 0.37, v: 0.52, mw: 0.44, mh: 0.8, rot: -3 }, { u: 0.63, v: 0.52, mw: 0.44, mh: 0.8, rot: 3 }, { u: 0.18, v: 0.48, mw: 0.38, mh: 0.68, rot: -11 }, { u: 0.82, v: 0.48, mw: 0.38, mh: 0.68, rot: 11 }],
  heroQuad: [{ u: 0.5, v: 0.5, mw: 0.52, mh: 0.92 }, { u: 0.17, v: 0.28, mw: 0.32, mh: 0.48, rot: -6 }, { u: 0.83, v: 0.28, mw: 0.32, mh: 0.48, rot: 6 }, { u: 0.18, v: 0.76, mw: 0.32, mh: 0.44, rot: 5 }, { u: 0.82, v: 0.76, mw: 0.32, mh: 0.44, rot: -5 }],
};

export const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const STRIP = 52;
const PANEL_DEFAULT = 410;
const SHADOW = "drop-shadow(0 20px 22px rgba(40,22,8,0.42)) drop-shadow(0 3px 5px rgba(40,22,8,0.35))";

/** A title set on one, two or three lines of about the same length. */
export function titleLines(title: string, roomy = false): string[] {
  const words = title.trim().split(/\s+/);
  const length = title.trim().length;
  // a wide panel carries more letters on a line: the big words are set on fewer lines, and so as large as can be
  const want = Math.min(words.length, roomy ? (length <= 13 ? 1 : length <= 36 ? 2 : 3) : length <= 9 ? 1 : length <= 26 ? 2 : 3);
  const lines: string[] = [];
  let rest = words;
  for (let left = want; left > 1; left--) {
    const target = rest.join(" ").length / left;
    let take = 1;
    while (take < rest.length - (left - 1) && Math.abs(rest.slice(0, take + 1).join(" ").length - target) <= Math.abs(rest.slice(0, take).join(" ").length - target)) take++;
    lines.push(rest.slice(0, take).join(" "));
    rest = rest.slice(take);
  }
  lines.push(rest.join(" "));
  return lines.filter(Boolean);
}

/**
 * The small English line under the title and the script line of place and year often say the same thing: it is written
 * once. A line of place and year alone moves to the script line; a fuller date keeps its own line without the repeat.
 */
export function englishLines(sub: string | null, place: string | null, year: string): { sub: string | null; year: string } {
  if (!sub || !year) return { sub, year };
  const words = (t: string): string[] => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const s = words(sub);
  const y = words(year);
  if (y.every((w) => s.includes(w))) {
    const onlyPlaceAndYear = s.every((w) => y.includes(w) || words(place ?? "").includes(w) || /^\d{3,4}$/.test(w));
    return onlyPlaceAndYear ? { sub: null, year: sub.replace(/[,\[\]]/g, "") } : { sub, year: "" };
  }
  return s.every((w) => y.includes(w)) ? { sub: null, year } : { sub, year };
}

/** the one thing worth a red seal, or none */
function sealOf(copy: DesignCopy): { he: string[]; en: string | null } | null {
  // what a person wrote in this very copy comes before anything the edition says
  if (copy.badges.includes("GLOSSES")) return { he: titleLines(BADGE_LABEL.GLOSSES.he), en: BADGE_LABEL.GLOSSES.en };
  if (copy.badges.includes("FIRST_EDITION")) return { he: titleLines(BADGE_LABEL.FIRST_EDITION.he), en: BADGE_LABEL.FIRST_EDITION.en };
  if (copy.multiWork && copy.volumeHe) return { he: titleLines(copy.volumeHe.replace(/ בכרך אחד$/, "")).concat("בכרך אחד"), en: null };
  if (copy.badges.includes("ERETZ_ISRAEL")) return { he: titleLines(BADGE_LABEL.ERETZ_ISRAEL.he), en: BADGE_LABEL.ERETZ_ISRAEL.en };
  return null;
}

export function buildHtml({ plan, copy, pictures, branding, fontsCss }: BuildInput): string {
  const { w: W, h: H } = PROFILE_SIZE[plan.profile];
  const PANEL = PROFILE_PANEL[plan.profile] ?? PANEL_DEFAULT;
  const t = THEMES[plan.palette];
  const plain = plan.family === "plain";
  const square = plan.profile === "square";
  const stripW = plan.branding.strip && !plain ? STRIP : 0;

  /* zones */
  const panelOnRight = plan.panelSide === "start";
  const panelH = square ? 360 : H;
  const panelW = plain ? 0 : square ? W - stripW : PANEL;
  const panelX = square || !panelOnRight ? 0 : W - stripW - PANEL;
  const zone = plain ? { x: 0, y: 0, w: W, h: H } : square ? { x: 0, y: 0, w: W - stripW, h: H - panelH } : { x: panelOnRight ? 0 : PANEL, y: 0, w: W - stripW - PANEL, h: H };
  const pad = plain ? 28 : 12;
  const bandRef = plain ? undefined : plan.magnifiers.find((m) => { const pic = pictures.get(m.ref); return !!pic && pic.width / pic.height > 2.2; })?.ref;
  const bandPic = bandRef ? pictures.get(bandRef) : undefined;
  const band = bandPic
    ? (() => {
        let w = Math.min(zone.w - 56, 430);
        let h = w / (bandPic.width / bandPic.height);
        if (h > H * 0.2) { h = H * 0.2; w = h * (bandPic.width / bandPic.height); }
        h = Math.max(h, 54);
        return { w, h, x: zone.x + (zone.w - w) / 2 - 7, y: zone.y + zone.h - h - 28 };
      })()
    : null;
  const Z = { x: zone.x + pad, y: zone.y + pad, w: zone.w - 2 * pad, h: zone.h - 2 * pad - (band ? band.h * 0.7 : 0) };
  const mirrored = !panelOnRight && !square;
  const toX = (u: number) => (mirrored ? Z.x + (1 - u) * Z.w : Z.x + u * Z.w);
  const clamp = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, v)));

  /* pictures */
  const visible = plan.images.filter((i) => !i.hidden && pictures.has(i.ref));
  const slots = ARR[plan.arrangement] ?? ARR.hero!;
  let imgs = "";
  visible.forEach((pi, i) => {
    const pic = pictures.get(pi.ref)!;
    const slot = slots[i] ?? slots[slots.length - 1]!;
    const a = pic.width / pic.height;
    const w = Math.min(Math.min(slot.mw * Z.w, slot.mh * Z.h * a) * (visible.length > 1 ? 1.1 : 1) * pi.scale, zone.w - 16, (zone.h - 16) * a);
    const h = w / a;
    // keep the picture inside the image zone (a "bleed" may cross the zone edge a little, never the panel)
    const cx = clamp(toX(slot.u + pi.jx), zone.x + w / 2 + 4, zone.x + zone.w - w / 2 - 4);
    const cy = clamp(Z.y + (slot.v + pi.jy) * Z.h, zone.y + h / 2 + 4, zone.y + zone.h - h / 2 - 4);
    const base = slot.rot !== undefined ? slot.rot + pi.rot * 0.4 : pi.rot;
    const rot = plain ? 0 : mirrored ? -base : base;
    imgs += `<img class="pic" src="${pic.uri}" alt="" style="left:${(cx - w / 2).toFixed(1)}px;top:${(cy - h / 2).toFixed(1)}px;width:${w.toFixed(1)}px;height:${h.toFixed(1)}px;transform:rotate(${rot.toFixed(1)}deg);filter:${SHADOW};z-index:${12 - i}">`;
  });

  /* the magnified detail: a long line of handwriting as a band across the foot, anything else in a circle */
  let mags = "";
  let magOnOuterSide = false;
  for (const m of plain ? [] : plan.magnifiers) {
    const pic = pictures.get(m.ref);
    if (!pic) continue;
    const caption = m.caption ? copy.captions[m.ref.slice(2)]?.he : undefined;
    if (band && m.ref === bandRef) {
      mags += `<div class="mag" data-mag style="left:${band.x.toFixed(1)}px;top:${band.y.toFixed(1)}px;width:${band.w.toFixed(1)}px;height:${band.h.toFixed(1)}px;border-radius:10px;background:${esc(pic.paper)}"><img src="${pic.uri}" alt="" style="width:116%;height:116%;object-fit:cover;flex-shrink:0"></div>`;
      if (caption) mags += `<div class="tagrow" style="left:${zone.x}px;width:${zone.w}px;top:${(band.y - 16).toFixed(1)}px"><span class="tag">${esc(caption)}</span></div>`;
      continue;
    }
    const aspect = pic.width / pic.height;
    const round = m.shape !== "rect" && aspect < 1.8 && aspect > 0.55;
    const size = clamp(m.size * Z.h, 140, 210);
    const long = Math.min(size * Math.max(aspect, 1), Z.w * 0.6);
    // a narrow upright detail (a gloss down a margin) keeps its shape without growing taller than the cover
    const tall = Math.min(long / aspect, size * 1.6);
    const box = round ? { w: size, h: size } : { w: tall * aspect, h: tall };
    // on the side of the picture zone away from the text, at the foot unless a person moved it
    const outer = mirrored || square ? zone.x + zone.w - box.w - 22 : zone.x + 18;
    const x = m.x !== null ? clamp(Z.x + m.x * Z.w - box.w / 2, zone.x + 10, zone.x + zone.w - box.w - 16) : outer;
    const y = clamp(m.y !== null ? Z.y + m.y * Z.h - box.h / 2 : zone.y + zone.h - box.h - 26, zone.y + 10, zone.y + zone.h - box.h - 12);
    magOnOuterSide = true;
    const fit = pic.padded && round ? "cover" : "contain";
    mags += `<div class="mag" data-mag style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px;width:${box.w.toFixed(1)}px;height:${box.h.toFixed(1)}px;border-radius:${round ? "50%" : "10px"};background:${esc(pic.paper)}"><img src="${pic.uri}" alt="" style="width:${fit === "cover" ? 100 : 94}%;height:${fit === "cover" ? 100 : 94}%;object-fit:${fit}"></div>`;
    if (caption) mags += `<div class="tagrow" style="left:${x.toFixed(1)}px;width:${(box.w + 8).toFixed(1)}px;top:${(y - 14).toFixed(1)}px"><span class="tag">${esc(caption)}</span></div>`;
  }

  /* the seal, on the side of the picture zone next to the text (the close-up has the other side) */
  const seal = !plain && plan.badge.show ? sealOf(copy) : null;
  const both = plan.languages === "he_en";
  const sealInner = mirrored || square ? zone.x + 16 : zone.x + zone.w - 148;
  const sealHtml = seal
    ? `<div class="seal" data-badge style="left:${sealInner.toFixed(1)}px;top:${(zone.y + zone.h - (band ? band.h + 170 : magOnOuterSide ? 200 : 164)).toFixed(1)}px"><div class="h">${seal.he.map((x) => `<span>${esc(x)}</span>`).join("")}</div>${both && seal.en ? `<div class="e" dir="ltr">${esc(seal.en)}</div>` : ""}</div>`
    : "";

  /* the text panel */
  let panel = "";
  const wideLead = !plain && !!copy.leadHe?.trim() && plan.profile === "bidspirit_large";
  if (!plain) {
    const he = HE[plan.heFont];
    const en = EN[plan.enFont];
    const kicker = plan.hook !== "none" ? copy.hookHe : null;
    const place = plan.show.placeYear ? [copy.placeHe, copy.yearHe].filter(Boolean).join(" ") : "";
    const detail = plan.show.subtitle ? copy.subtitleHe : null;
    const sub = detail ?? [plan.show.author ? copy.authorHe : null, place].filter(Boolean).join(" · ");
    // a missing English name never hides the English big words and the lines under them
    const english = both && !!(copy.titleEn || (copy.leadHe?.trim() && copy.leadEn?.trim()));
    const enKicker = english && plan.hook !== "none" ? copy.hookEn : null;
    const { sub: enSub, year: enYear } = englishLines(english && plan.show.subtitle ? copy.subtitleEn : null, copy.placeEn, both && plan.show.placeYear ? [copy.placeEn, copy.yearEn].filter(Boolean).join(" ") : "");
    const lines = (text: string, roomy = false) => titleLines(text, roomy).map((x) => `<span>${esc(x)}</span>`).join("");
    // the big words are what draws the eye; the name of the book is then the line under them
    const lead = copy.leadHe?.trim() ? copy.leadHe : null;
    // on the wide picture the words get the room: larger type, fewer lines, no ornament between them and the name
    const top = lead
      ? `<div class="half upper"><div class="th" data-fit style="font-size:${Math.round((he.size ?? 80) * (square ? 0.78 : wideLead ? 1.12 : 1))}px">${lines(lead, wideLead)}</div><div class="fit nm">${esc(copy.titleHe)}</div>${sub ? `<div class="fit sh">${esc(sub)}</div>` : ""}${wideLead ? "" : `<div class="orn"><i></i><b></b><i></i></div>`}</div>`
      : `<div class="half upper">${kicker ? `<div class="fit kh">${esc(kicker)}</div>` : ""}<div class="th" data-fit style="font-size:${Math.round((he.size ?? 80) * (square ? 0.78 : 1))}px">${lines(copy.titleHe)}</div>${sub ? `<div class="fit sh">${esc(sub)}</div>` : ""}<div class="orn"><i></i><b></b><i></i></div></div>`;
    // without an English title the lower half still carries the place and year, in Hebrew
    const leadEn = lead && copy.leadEn?.trim() ? copy.leadEn : null;
    const lower = english
      ? leadEn
        ? `<div class="te" data-fit style="font-size:${square ? 46 : wideLead ? 70 : 62}px">${lines(leadEn, wideLead)}</div>${copy.titleEn ? `<div class="fit se nmE">${esc(copy.titleEn)}</div>` : ""}${enSub ? `<div class="fit se">${esc(enSub)}</div>` : ""}${enYear ? `<div class="fit sc">${esc(enYear)}</div>` : ""}`
        : `${enKicker ? `<div class="fit ke">${esc(enKicker)}</div>` : ""}<div class="te" data-fit style="font-size:${square ? 46 : 62}px">${lines(copy.titleEn!)}</div>${enSub ? `<div class="fit se">${esc(enSub)}</div>` : ""}${enYear ? `<div class="fit sc">${esc(enYear)}</div>` : ""}`
      : `${detail && place ? `<div class="fit hy" dir="rtl">${esc(place)}</div>` : ""}${enYear ? `<div class="fit sc" dir="ltr">${esc(enYear)}</div>` : ""}`;
    const style = square ? `left:0;top:${H - panelH}px;width:${panelW}px;height:${panelH}px;flex-direction:row-reverse` : `left:${panelX}px;top:0;width:${panelW}px;height:${H}px`;
    panel = `<div class="panel" data-panel style="${style}">${top}<div class="half lower" dir="${english ? "ltr" : "rtl"}">${lower}</div></div>`;
  }

  /* background: the picture zone, with a page of the book behind it only as a faint watermark */
  const page = plan.bgPageRef ? pictures.get(plan.bgPageRef) : undefined;
  const bg = plain
    ? `<div class="fill" style="background:${t.cream}"></div>`
    : `<div class="fill" style="background:${t.cream}"></div><div style="position:absolute;left:${zone.x}px;top:${zone.y}px;width:${zone.w}px;height:${zone.h}px;background:radial-gradient(ellipse at 50% 45%,#fbf6ea 0%,${t.light} 100%)"></div>${page ? `<div data-page-bg style="position:absolute;left:${zone.x}px;top:${zone.y}px;width:${zone.w}px;height:${zone.h}px;background:url('${page.uri}') center/cover;opacity:0.09;filter:grayscale(1)"></div>` : ""}`;
  const edge = plain || square ? "" : `<div style="position:absolute;top:0;height:${H}px;width:14px;left:${mirrored ? zone.x : zone.x + zone.w - 14}px;background:linear-gradient(${mirrored ? 90 : 270}deg,rgba(40,22,8,0.22),rgba(40,22,8,0));z-index:25"></div>`;

  /* the house strip (lot number only once the book is in a catalog) */
  const logo = plan.branding.logo && branding.marks ? branding.marks : null;
  const strip = stripW ? `<div class="strip">${!profileShowsLotNumber(plan.profile) && branding.marks ? `<img class="logo" src="${branding.marks.logo}" alt="">` : `<div class="lotno">${profileShowsLotNumber(plan.profile) ? (branding.lotNumber ?? "") : ""}</div>`}<div class="vert">${esc(branding.marks ? "אבות · בית מכירות פומביות" : branding.houseName)}</div>${logo ? `<img class="mark" src="${logo.gold}" alt="">` : "<span></span>"}</div>` : "";

  const he = HE[plan.heFont];
  const en = EN[plan.enFont];
  const small = SUB[plan.subFont];
  const smallEn = SUB_EN[plan.subEnFont];
  const px = (size: number, k: number) => `${Math.round(size * k)}px`;
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'">
<style>
${fontsCss}
*{box-sizing:border-box;margin:0;padding:0}
body{width:${W}px;height:${H}px;overflow:hidden;font-family:'Noto Serif Hebrew',serif;background:${t.cream}}
.root{position:relative;width:${W}px;height:${H}px;overflow:hidden}
.fill{position:absolute;left:0;top:0;right:0;bottom:0}
.pic{position:absolute;display:block}
.mag{position:absolute;border:4px solid ${t.cream};box-shadow:0 0 0 2px ${t.accent},0 14px 24px rgba(30,16,6,0.45);overflow:hidden;z-index:30;display:flex;align-items:center;justify-content:center}
.mag img{display:block}
.panel{position:absolute;display:flex;flex-direction:column;z-index:10;overflow:hidden;text-align:center}
.half{flex:1 1 0;min-width:0;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 26px;overflow:hidden}
.upper{background:${t.cream};color:${t.ink}}
.lower{background:linear-gradient(180deg,${t.dark} 0%,${t.dark2} 100%);color:${t.cream}}
.fit{white-space:nowrap;max-width:100%;flex-shrink:0}
.kh{font-family:${small.fam};font-weight:${small.w};font-size:${px(24, small.k)};line-height:1.15;color:${t.accent}}
.th span{${he.finish?.(t) ?? ""}}
.th{font-family:${he.title ?? he.fam};font-weight:${he.w};line-height:1;margin:8px 0 10px;display:flex;flex-direction:column;align-items:center;max-width:100%;flex-shrink:0}
.th span,.te span{white-space:nowrap}
.nm{font-family:${small.fam};font-weight:700;font-size:${px(34, small.k)};line-height:1.15;color:${t.accent};margin-top:4px}
.nmE{font-weight:700;font-size:${px(26, smallEn.k)};color:${t.cream}}
.sh{font-family:${small.fam};font-weight:${small.w};font-size:${px(25, small.k)};line-height:1.2}
${wideLead ? `.nm{font-size:${px(44, small.k)};margin-top:2px}.sh{font-size:${px(30, small.k)}}.nmE{font-size:${px(33, smallEn.k)}}.se{font-size:${px(26, smallEn.k)}}` : ""}
.ke{font-family:${smallEn.fam};font-weight:${smallEn.w};font-style:${smallEn.italic ? "italic" : "normal"};font-size:${px(20, smallEn.k)};line-height:1.2}
.te{font-family:${en.fam};font-weight:${en.w};color:${t.gold};line-height:1;margin:8px 0;display:flex;flex-direction:column;align-items:center;max-width:100%;flex-shrink:0}
.se{font-family:${smallEn.fam};font-weight:${smallEn.w};font-style:${smallEn.italic ? "italic" : "normal"};font-size:${px(21, smallEn.k)};line-height:1.2}
.sc{font-family:${SCRIPT[plan.script]};font-size:44px;line-height:1.2;color:${t.gold};margin-top:2px}
.hy{font-family:${small.fam};font-weight:${small.w};font-size:34px;line-height:1.3;color:${t.gold}}
.orn{display:flex;align-items:center;gap:8px;width:190px;margin:12px auto 0;flex-shrink:0}
.orn i{flex:1;height:1px;background:${t.accent}}.orn b{width:7px;height:7px;transform:rotate(45deg);background:${t.accent}}
${plan.ornament === "double" ? `.orn i{height:4px;background:none;border-top:1px solid ${t.accent};border-bottom:1px solid ${t.accent}}.orn b{width:10px;height:10px;background:none;border:1.5px solid ${t.accent}}` : ""}
${plan.ornament === "flanked" ? `.kh{display:flex;align-items:center;gap:10px}.kh:before,.kh:after{content:"";width:26px;height:1px;background:${t.accent}}.orn{width:70px;gap:0}.orn b{display:none}` : ""}
.seal{position:absolute;z-index:32;width:132px;height:132px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#b8262a,#8c1418);box-shadow:0 12px 20px rgba(60,8,8,0.45);display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fbeec8;transform:rotate(-7deg);text-align:center}
.seal:before{content:"";position:absolute;left:6px;top:6px;right:6px;bottom:6px;border-radius:50%;border:1.5px solid rgba(251,238,200,0.75)}
.seal .h{font-family:'Frank Ruhl Libre',serif;font-weight:900;font-size:21px;line-height:1.04;display:flex;flex-direction:column;align-items:center}
.seal .e{font-family:'Cormorant Garamond',serif;font-style:italic;font-weight:500;font-size:15px;line-height:1.05;margin-top:3px;max-width:100px}
.tagrow{position:absolute;display:flex;justify-content:center;z-index:34}
.tag{font-family:'David Libre',serif;font-weight:700;font-size:17px;line-height:1;color:#f6ebcb;background:${t.dark2};border:1px solid ${t.gold};border-radius:20px;padding:6px 16px;white-space:nowrap}
.strip{position:absolute;right:0;top:0;bottom:0;width:${STRIP}px;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:18px 0;z-index:40;background:${t.dark2};color:${t.gold};border-left:1px solid rgba(224,189,110,0.45)}
.strip .lotno{font-family:'Bellefair',serif;font-size:22px;line-height:1;min-height:22px}
.strip .vert{writing-mode:vertical-rl;font-family:'Bellefair',serif;font-size:14px;letter-spacing:5px;white-space:nowrap}
.strip .mark{width:40px;height:auto}
${!profileShowsLotNumber(plan.profile) ? `.strip .logo{width:40px;height:auto;flex-shrink:0}.strip .lotno{display:none}.strip .vert{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%)}` : ""}
</style></head><body><div class="root">
${bg}
${imgs}
${edge}
${mags}
${sealHtml}
${panel}
${strip}
</div></body></html>`;
}

/**
 * Runs inside the rendering page (through the automation protocol; the page itself has no script): shrinks titles and
 * lines that do not fit their half of the panel, and reports what could not be made to fit. Kept as source text so it
 * is exactly what runs.
 */
export const FIT_SCRIPT = `(async () => {
  const els = [...document.querySelectorAll('.th,.te,.fit,.seal .h,.seal .e,.tag,.strip div')];
  await Promise.all(els.map(el => { const c = getComputedStyle(el); return document.fonts.load(c.fontStyle + ' ' + c.fontWeight + ' ' + c.fontSize + ' ' + c.fontFamily, el.textContent).catch(() => {}); }));
  await document.fonts.ready;
  const warnings = [];
  const size = (el) => parseFloat(getComputedStyle(el).fontSize);
  const room = (el) => { const p = el.closest('.half'); const c = getComputedStyle(p); return p.clientWidth - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight) - 4; };
  for (const el of document.querySelectorAll('.th,.te')) { let s = size(el); const wide = () => [...el.children].some(c => c.getBoundingClientRect().width > room(el)); while (wide() && s > 24) { s -= 1; el.style.fontSize = s + 'px'; } if (wide()) warnings.push('השם ארוך מדי ללוח: ' + el.textContent.slice(0, 60)); }
  for (const el of document.querySelectorAll('.fit')) { let s = size(el); while (el.scrollWidth > room(el) && s > 12) { s -= 1; el.style.fontSize = s + 'px'; } if (el.scrollWidth > room(el)) { el.style.whiteSpace = 'normal'; warnings.push('טקסט ארוך נשבר לשורות: ' + el.textContent.slice(0, 60)); } }
  for (const half of document.querySelectorAll('.half')) {
    let guard = 0;
    const over = () => [...half.children].reduce((h, c) => h + c.getBoundingClientRect().height + parseFloat(getComputedStyle(c).marginTop) + parseFloat(getComputedStyle(c).marginBottom), 0) > half.clientHeight - 14;
    while (over() && guard++ < 30) for (const el of half.querySelectorAll('.th,.te,.fit')) el.style.fontSize = (size(el) * 0.95) + 'px';
    if (over()) warnings.push('לוח הטקסט צפוף מדי');
  }
  const rect = (e) => e.getBoundingClientRect();
  const hit = (a, b) => a.left < b.right - 2 && a.right > b.left + 2 && a.top < b.bottom - 2 && a.bottom > b.top + 2;
  const panel = document.querySelector('[data-panel]');
  const strip = document.querySelector('.strip');
  const mags = [...document.querySelectorAll('[data-mag]')];
  for (const m of mags) { if (panel && hit(rect(m), rect(panel))) warnings.push('התקריב מכסה חלק מלוח הטקסט'); if (strip && hit(rect(m), rect(strip))) warnings.push('התקריב מכסה את פס המיתוג'); }
  const seal = document.querySelector('[data-badge]');
  if (seal && mags.some(m => hit(rect(seal), rect(m)))) {
    // up to the head of the picture side first; only when there is no room there either is it left out
    seal.style.top = '18px';
    if (mags.some(m => hit(rect(seal), rect(m)))) { seal.remove(); warnings.push('העיגול האדום הוסר כדי לא לכסות את התקריב'); }
  }
  return [...new Set(warnings)];
})()`;
