/*
 * (plan + verified texts + pictures) -> one self-contained HTML page, ported from the AVOT covers prototype
 * (src/render.js) with its four families and extended with a minimal family, more picture layouts and close-ups.
 *
 * Safety: every text is escaped; every colour, font and layout comes from the lists below; every asset is embedded as
 * a data: URI; the page carries a Content-Security-Policy that allows nothing else. No script in the page.
 * Pure (no files, no network): unit tested. render.ts turns it into pixels.
 */
import { BADGE_LABEL, type DesignCopy } from "./types";
import { PROFILE_SIZE, type DesignPlan, type Palette } from "./plan";

export interface EmbeddedPicture {
  /** data:image/...;base64 */
  uri: string;
  width: number;
  height: number;
  /** average paper colour, behind a close-up that is shown whole */
  paper: string;
  isCrop: boolean;
  /** for a close-up: where it was cut from its source photo (relative), for the connector line */
  sourceRef?: string | null;
  box?: { x: number; y: number; w: number; h: number } | null;
  /** a close-up cut with room around its area (the area sits inside the inscribed ellipse): it may fill the whole shape */
  padded?: boolean;
}

export interface Branding {
  houseName: string;
  /** the Avot marks are used only for the Avot house */
  marks: { gold: string; dark: string } | null;
  lotNumber: number | null;
}

export interface BuildInput {
  plan: DesignPlan;
  copy: DesignCopy;
  pictures: Map<string, EmbeddedPicture>;
  branding: Branding;
  fontsCss: string;
}

interface Pal {
  bg: string;
  ink: string;
  ink2: string;
  accent: string;
  strip: string;
  stripFg: string;
  top?: string;
  bottom?: string;
  gold?: string;
  light?: string;
  light2?: string;
  glow?: string;
  text?: string;
  text2?: string;
}

export const PAL: Record<Palette, Pal> = {
  maroon: { bg: "#F4EDE0", ink: "#2A1E15", ink2: "#4B3C2D", accent: "#7B1E22", strip: "#3A1A17", stripFg: "#E2C27A" },
  navy: { bg: "#F2EEE6", ink: "#1C2533", ink2: "#46505E", accent: "#1F3A5F", strip: "#16243A", stripFg: "#D9BE7A" },
  bronze: { bg: "#F3ECDF", ink: "#2A2119", ink2: "#4E4031", accent: "#7A5B1E", strip: "#2F271F", stripFg: "#D9B866" },
  forest: { bg: "#E9E0CF", top: "#F6F0E4", bottom: "#1F3A32", ink: "#1F3A32", ink2: "#3A4E46", gold: "#D7B56D", light: "#F4EDE0", light2: "#CFC5B0", strip: "#142820", stripFg: "#D7B56D", accent: "#1F3A32" },
  indigo: { bg: "#E8E3D8", top: "#F6F2EA", bottom: "#27304D", ink: "#27304D", ink2: "#4A5170", gold: "#D9BE7A", light: "#F2EEE6", light2: "#C9C6D6", strip: "#1A2036", stripFg: "#D9BE7A", accent: "#27304D" },
  burgundy: { bg: "#ECE2D3", top: "#F7F0E5", bottom: "#5A1E22", ink: "#5A1E22", ink2: "#6E3A3A", gold: "#E2C27A", light: "#F6ECE2", light2: "#E0C9C0", strip: "#3D1316", stripFg: "#E2C27A", accent: "#5A1E22" },
  espresso: { bg: "#17120E", glow: "rgba(214,170,96,0.38)", gold: "#D9B866", text: "#E9DFC9", text2: "#BFB39C", strip: "#0E0B08", stripFg: "#D9B866", ink: "#E9DFC9", ink2: "#BFB39C", accent: "#D9B866" },
  midnight: { bg: "#10161F", glow: "rgba(160,180,210,0.26)", gold: "#D4B46A", text: "#E6E2D8", text2: "#AEB4BE", strip: "#0A0E14", stripFg: "#D4B46A", ink: "#E6E2D8", ink2: "#AEB4BE", accent: "#D4B46A" },
  ink: { bg: "#141414", glow: "rgba(225,205,165,0.30)", gold: "#D9B866", text: "#ECE6DA", text2: "#B9B2A4", strip: "#0B0B0B", stripFg: "#D9B866", ink: "#ECE6DA", ink2: "#B9B2A4", accent: "#D9B866" },
  ivory: { bg: "#F7F4EC", ink: "#23201B", ink2: "#5A5348", accent: "#6B5836", strip: "#2B2721", stripFg: "#D9C58E" },
  slate: { bg: "#ECEBE7", ink: "#1E2328", ink2: "#4B545C", accent: "#34495A", strip: "#222A31", stripFg: "#D5C28D" },
};

const HE = {
  suez: { fam: "'Suez One', serif", w: 400 },
  frank900: { fam: "'Frank Ruhl Libre', serif", w: 900 },
  frank400: { fam: "'Frank Ruhl Libre', serif", w: 500 },
  david700: { fam: "'David Libre', serif", w: 700 },
  bellefair: { fam: "'Bellefair', serif", w: 400 },
  bonanova: { fam: "'Bona Nova SC', 'Frank Ruhl Libre', serif", w: 700 },
  rashi: { fam: "'Noto Rashi Hebrew', 'David Libre', serif", w: 600 },
};
const EN = { playfair: { fam: "'Playfair Display', serif", title: 700, year: 900 }, cormorant: { fam: "'Cormorant Garamond', serif", title: 600, year: 600 } };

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
const SHADOW_DARK = "drop-shadow(0 26px 28px rgba(0,0,0,0.82)) drop-shadow(0 0 1px rgba(217,184,102,0.45))";
const SHADOW = "drop-shadow(0 18px 22px rgba(50,32,14,0.40)) drop-shadow(0 3px 5px rgba(40,26,12,0.35))";

export function buildHtml({ plan, copy, pictures, branding, fontsCss }: BuildInput): string {
  const { w: W, h: H } = PROFILE_SIZE[plan.profile];
  const p = PAL[plan.palette];
  const plain = plan.family === "plain";
  const dark = plan.family === "dark";
  const square = plan.profile === "square";
  const stripW = plan.branding.strip && !plain ? STRIP : 0;
  // a rich cover tells everything in the panel, large; no ribbon, no bar under the pictures, no seal
  const aboutOn = plan.show.about !== false;
  const rich = !plain && (aboutOn && (!!copy.aboutHe || copy.points.length > 0) || (plan.badge.show && copy.badges.length >= 2));
  const barNeeded = !rich && (plan.hook === "strip" || plan.magnifiers.some((m) => m.caption && copy.captions[m.ref.slice(2)]));
  // a long handwritten line (a gloss) is shown as a wide band across the foot of the pictures
  const bandRef = plain ? undefined : plan.magnifiers.find((m) => { const pic = pictures.get(m.ref); return !!pic && pic.width / pic.height > 2.6; })?.ref;

  // zones
  const panelH = square ? 330 : H;
  const panelW = plain ? 0 : square ? W - stripW : plan.panelWidth;
  const panelX = square ? 0 : plan.panelSide === "start" ? W - stripW - panelW : 0;
  const zone = plain ? { x: 0, y: 0, w: W, h: H } : square ? { x: 0, y: 0, w: W - stripW, h: H - panelH } : { x: plan.panelSide === "start" ? 0 : panelW, y: 0, w: W - stripW - panelW, h: H };
  const pad = plain ? 28 : rich ? 14 : 24;
  const bandPic = bandRef ? pictures.get(bandRef) : undefined;
  const band = bandPic ? (() => {
    let w = zone.w - 44;
    let h = w / (bandPic.width / bandPic.height);
    const max = H * 0.22;
    if (h > max) { h = max; w = h * (bandPic.width / bandPic.height); }
    h = Math.max(h, 54);
    return { w, h, x: zone.x + (zone.w - w) / 2 - 7, y: zone.y + zone.h - h - 30 - (barNeeded ? 40 : 0) };
  })() : null;
  const Z = { x: zone.x + pad, y: zone.y + pad, w: zone.w - 2 * pad, h: zone.h - 2 * pad - (barNeeded ? 38 : 0) - (band ? band.h + 40 : 0) };
  const mirrored = plan.panelSide === "end";
  const toX = (u: number) => (mirrored ? Z.x + (1 - u) * Z.w : Z.x + u * Z.w);

  /* pictures */
  const placed = new Map<string, { cx: number; cy: number; w: number; h: number; rot: number }>();
  const visible = plan.images.filter((i) => !i.hidden && pictures.has(i.ref));
  const slots = ARR[plan.arrangement] ?? ARR.hero!;
  let imgs = "";
  visible.forEach((pi, i) => {
    const pic = pictures.get(pi.ref)!;
    const slot = slots[i] ?? slots[slots.length - 1]!;
    const a = pic.width / pic.height;
    const w = Math.min(slot.mw * Z.w, slot.mh * Z.h * a) * pi.scale;
    const h = w / a;
    // keep the picture inside the image zone (a "bleed" may cross the zone edge a little, never the panel)
    const clamp = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, v)));
    const cx = clamp(toX(slot.u + pi.jx), zone.x + w / 2 + 4, zone.x + zone.w - w / 2 - 4);
    const cy = clamp(Z.y + (slot.v + pi.jy) * Z.h, zone.y + h / 2 + 4, zone.y + zone.h - h / 2 - 4);
    const base = slot.rot !== undefined ? slot.rot + pi.rot * 0.4 : pi.rot;
    const rot = plain ? 0 : mirrored ? -base : base;
    placed.set(pi.ref, { cx, cy, w, h, rot });
    imgs += `<img class="pic" src="${pic.uri}" alt="" style="left:${(cx - w / 2).toFixed(1)}px;top:${(cy - h / 2).toFixed(1)}px;width:${w.toFixed(1)}px;height:${h.toFixed(1)}px;transform:rotate(${rot.toFixed(1)}deg);filter:${dark ? SHADOW_DARK : SHADOW};z-index:${12 - i}">`;
  });

  /* close-ups */
  const ring = dark ? p.gold! : "#C9A24A";
  let mags = "";
  let lines = "";
  const captions: { he: string; en: string | null }[] = [];
  for (const m of plan.magnifiers) {
    const pic = pictures.get(m.ref);
    if (!pic) continue;
    if (band && m.ref === bandRef) {
      const label = m.caption ? copy.captions[m.ref.slice(2)]?.he : undefined;
      mags += `<div class="mag" data-mag style="left:${band.x.toFixed(1)}px;top:${band.y.toFixed(1)}px;width:${band.w.toFixed(1)}px;height:${band.h.toFixed(1)}px;border-radius:6px;border-color:${ring};background:${esc(pic.paper)}"><img src="${pic.uri}" alt="" style="width:99%;height:97%;object-fit:contain"></div>`;
      if (label) mags += `<div class="tagrow" style="left:${zone.x}px;width:${zone.w}px;top:${(band.y - 16).toFixed(1)}px"><span class="tag" style="border-color:${ring}">${esc(label)}</span></div>`;
      continue;
    }
    const aspect = pic.width / pic.height;
    // a long signature is never squeezed into a circle: it keeps its whole width
    const shape = m.shape === "circle" && (aspect > 1.25 || aspect < 0.8) ? (aspect > 2.2 ? "rect" : "oval") : m.shape === "oval" && aspect > 2.6 ? "rect" : m.shape;
    const base = m.size * Z.h;
    const box =
      shape === "circle" ? { w: base, h: base } : shape === "oval" ? { h: base * 0.92, w: Math.min(base * 0.92 * Math.max(1.25, Math.min(aspect, 1.8)), Z.w * 0.62) } : { h: Math.min(base * 0.92, (Z.w * 0.62) / aspect), w: Math.min(base * 0.92 * aspect, Z.w * 0.62) };
    const pos = { "bottom-outer": [0.2, 0.8], "bottom-inner": [0.8, 0.8], "top-outer": [0.2, 0.2], "top-inner": [0.8, 0.2] }[m.corner] as [number, number];
    let x = m.x !== null ? Z.x + m.x * Z.w - box.w / 2 : toX(pos[0]) - box.w / 2;
    let y = m.y !== null ? Z.y + m.y * Z.h - box.h / 2 : Z.y + pos[1] * Z.h - box.h / 2;
    x = Math.max(zone.x + 10, Math.min(x, zone.x + zone.w - box.w - 16));
    y = Math.max(zone.y + 10, Math.min(y, Z.y + Z.h - box.h + 6));
    const radius = shape === "rect" ? "6px" : "50%";
    const inner = pic.padded && shape !== "rect" ? 100 : shape === "rect" ? 96 : 84;
    const fit = pic.padded && shape !== "rect" ? "cover" : "contain";
    mags += `<div class="mag" data-mag style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px;width:${box.w.toFixed(1)}px;height:${box.h.toFixed(1)}px;border-radius:${radius};border-color:${ring};background:${esc(pic.paper)}"><img src="${pic.uri}" alt="" style="width:${inner}%;height:${inner}%;object-fit:${fit}"></div>`;
    const caption = m.caption ? copy.captions[m.ref.slice(2)] : undefined;
    if (caption) captions.push({ he: caption.he, en: plan.languages === "he_en" ? caption.en : null });
    if (caption && rich) mags += `<div class="tagrow" style="left:${x.toFixed(1)}px;width:${(box.w + 14).toFixed(1)}px;top:${(y - 14).toFixed(1)}px"><span class="tag" style="border-color:${ring}">${esc(caption.he)}</span></div>`;
    // a line from the close-up to the place it was taken from, when that photo is on the cover
    const src = pic.sourceRef ? placed.get(pic.sourceRef) : undefined;
    if (m.connector && src && pic.box) {
      const rad = (src.rot * Math.PI) / 180;
      const dx = (pic.box.x + pic.box.w / 2 - 0.5) * src.w;
      const dy = (pic.box.y + pic.box.h / 2 - 0.5) * src.h;
      const tx = src.cx + dx * Math.cos(rad) - dy * Math.sin(rad);
      const ty = src.cy + dx * Math.sin(rad) + dy * Math.cos(rad);
      const mx = x + box.w / 2;
      const my = y + box.h / 2;
      lines += `<line x1="${mx.toFixed(1)}" y1="${my.toFixed(1)}" x2="${tx.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="${ring}" stroke-width="2.5" stroke-dasharray="1 0"/><circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="6" fill="none" stroke="${ring}" stroke-width="2.5"/>`;
    }
  }

  /* bottom bar */
  let bar = "";
  if (!plain && barNeeded) {
    const cap = captions[0] ?? (plan.hook === "strip" && copy.hookHe ? { he: copy.hookHe, en: plan.languages === "he_en" ? copy.hookEn : null } : null);
    if (cap) bar = `<div class="bar" style="left:${zone.x}px;width:${zone.w}px;top:${zone.y + zone.h - 40}px;background:${dark ? "#0B0907" : "#1A1410"}"><span class="bhe fitline">${esc(cap.he)}</span>${cap.en ? `<span class="ben" dir="ltr" style="color:${ring}">${esc(cap.en)}</span>` : ""}</div>`;
  }

  /* ribbon, badge */
  const ribbon =
    !plain && !rich && plan.hook === "ribbon" && copy.hookHe && plan.panelSide === "start"
      ? `<div class="ribbon" style="background:${p.accent && !dark && plan.family !== "twotone" ? p.accent : "#8E1B1F"}"><div class="r1 fitline">${esc(copy.hookHe)}</div>${plan.languages === "he_en" && copy.hookEn ? `<div class="r2" dir="ltr">${esc(copy.hookEn)}</div>` : ""}</div>`
      : "";
  const badge = !rich && plan.badge.show && copy.badges[0] ? BADGE_LABEL[copy.badges[0]] : null;
  const badgeHtml = (col: string, text: string, bg: string, seal: boolean) =>
    badge ? `<div class="badge${seal ? " seal" : ""}" style="border-color:${col};color:${text};background:${bg}"><div class="b1" style="color:${seal ? "#fff" : col}">${esc(badge.he)}</div>${plan.languages === "he_en" ? `<div class="b2" dir="ltr">${esc(badge.en)}</div>` : ""}</div>` : "";
  const badgeOnImage = !plain && badge && plan.badge.where === "image" && !ribbon ? `<div class="onimage" data-badge style="left:${(toX(0.88) - 56).toFixed(1)}px;top:${(Z.y + 0.1 * Z.h - 30).toFixed(1)}px">${badgeHtml("#FFFFFF", "#FFFFFF", dark ? "#6E5420" : p.accent, true)}</div>` : "";

  /* background */
  const textPage = plan.bgPageRef ? pictures.get(plan.bgPageRef) : undefined;
  const cx = zone.x + zone.w / 2;
  const cy = zone.y + zone.h / 2;
  let bg = `<div class="fill" style="background:${p.bg}"></div>`;
  // the book's own page, enlarged so only its lines of text show, faded towards the middle where the books stand
  const pageTexture = (opacity: number, filter: string) =>
    textPage && !plain
      ? `<div style="position:absolute;left:${zone.x}px;top:${zone.y}px;width:${zone.w}px;height:${zone.h}px;background-image:url('${textPage.uri}');background-size:260% auto;background-position:22% 46%;opacity:${opacity};filter:${filter};-webkit-mask-image:radial-gradient(ellipse at 50% 50%, rgba(0,0,0,0.45) 0%, rgba(0,0,0,1) 85%)"></div>`
      : "";
  const frame = (color: string) => (plain ? "" : `<div style="position:absolute;left:${zone.x + 14}px;top:${zone.y + 14}px;width:${zone.w - 28}px;height:${zone.h - 28}px;border:1px solid ${color};opacity:.45"></div>`);
  if (dark) bg += `<div class="fill" style="background:radial-gradient(ellipse 420px 360px at ${cx}px ${cy}px, ${p.glow} 0%, rgba(0,0,0,0) 100%)"></div>` + pageTexture(0.13, "grayscale(1) contrast(1.15)") + frame(p.gold!);
  else if (plan.family === "twotone") bg += pageTexture(0.18, "sepia(0.55)") + frame(p.bottom!) + `<div class="fill" style="background:radial-gradient(ellipse 360px 320px at ${cx}px ${cy}px, rgba(255,252,244,0.92) 0%, rgba(255,252,244,0) 100%)"></div>`;
  else if (plan.family === "split" || plan.family === "minimal") bg += pageTexture(plan.family === "minimal" ? 0.1 : 0.18, "sepia(0.55)") + frame(p.accent) + `<div class="fill" style="background:radial-gradient(ellipse 380px 320px at ${cx}px ${cy}px, rgba(255,253,248,0.55) 0%, rgba(255,253,248,0) 100%)"></div>`;
  else if (plan.family === "parchment" && textPage) {
    // the page lies behind the whole cover: very pale, and paler still behind the text, which has to be read
    const wash = square ? `left:0;top:${H - panelH}px;width:${W}px;height:${panelH}px` : `left:${panelX}px;top:0;width:${panelW}px;height:${H}px`;
    bg += `<div class="fill" data-page-bg style="background-image:url('${textPage.uri}');background-size:cover;background-position:center;opacity:0.13;filter:grayscale(1) sepia(0.4)"></div><div style="position:absolute;${wash};background:radial-gradient(ellipse at 50% 50%, ${p.bg} 40%, rgba(255,252,245,0) 100%)"></div><div class="fill" style="background:radial-gradient(ellipse at 45% 50%, rgba(255,252,245,0) 55%, rgba(120,90,50,0.16) 100%)"></div><div style="position:absolute;left:14px;top:14px;right:${stripW + 14}px;bottom:14px;border:1px solid ${p.accent};opacity:.55"></div>`;
  } else if (!plain) {
    bg += `<div class="fill" style="background:radial-gradient(ellipse 380px 320px at ${cx}px ${cy}px, rgba(255,253,248,0.9) 0%, rgba(255,253,248,0) 100%)"></div>`;
  }

  /* panel */
  const he = HE[plan.heFont];
  const en = EN[plan.enFont];
  const both = plan.languages === "he_en";
  const yearFam = plan.yearScript ? "'Pinyon Script', cursive" : en.fam;
  const yearW = plan.yearScript ? 400 : en.year;
  const enYear = both && plan.show.placeYear ? [copy.placeEn, copy.yearEn].filter(Boolean).join(" ") : "";
  const heLine = [plan.show.author ? copy.authorHe : null, plan.show.placeYear ? [copy.placeHe, copy.yearHe].filter(Boolean).join(" ") : null].filter(Boolean).join(" · ");
  // without an English line the civil year still stands out (Hebrew only covers show it too)
  const yearOnly = !enYear && plan.show.placeYear ? (copy.yearEn ?? "") : "";
  const kicker = plan.hook === "kicker" && copy.hookHe ? (both && copy.hookEn ? `<div class="fit kicker" dir="ltr" style="color:${p.accent}">${esc(copy.hookEn)}</div>` : `<div class="fit kicker he" style="color:${p.accent}">${esc(copy.hookHe)}</div>`) : "";
  const badgeInPanel = !plain && (plan.badge.where === "panel" || !!ribbon);
  const subtitle = plan.show.subtitle ? copy.subtitleHe : null;
  const logo = plan.branding.logo && branding.marks ? branding.marks : null;
  const about = plan.show.about !== false ? copy.aboutHe : null;
  const points = plan.show.about !== false ? copy.points : [];
  const longTitle = copy.titleHe.length > 22;
  const titleClass = longTitle ? "he-title long" : "fit he-title";
  const titleSize = (size: number) => (longTitle ? Math.min(size, 42) : size);
  const aboutHtml = (color: string) => (about ? `<div class="about" style="color:${color}">${about.split(/(?<=[.!?])\s+/).map((x) => `<p>${esc(x)}</p>`).join("")}</div>` : "");
  const pointsHtml = (color: string, mark: string) => (points.length ? `<ul class="points" style="color:${color}">${points.map((x) => `<li><i style="color:${mark}">◆</i> ${esc(x.he)}</li>`).join("")}</ul>` : "");
  const divider = (color: string) => (plan.emblemDivider && logo ? `<img class="emblem" src="${dark ? logo.gold : logo.dark}" alt="">` : `<div class="orn"><i style="background:${color}"></i><b style="border-color:${color}"></b><s style="background:${color}"></s><b style="border-color:${color}"></b><i style="background:${color}"></i></div>`);

  const panelStyle = square ? `left:0;top:${H - panelH}px;width:${panelW}px;height:${panelH}px` : `left:${panelX}px;top:0;width:${panelW}px;height:${H}px`;
  let panel = "";
  if (rich) {
    const two = plan.family === "twotone";
    const onDark = dark;
    const top = { ink: two ? p.ink : p.ink, accent: onDark ? p.gold! : (p.accent ?? p.ink), foil: onDark ? "foil-gold" : "foil-ink" };
    const low = two ? { ink: p.light!, accent: p.gold!, foil: "foil-gold" } : { ink: p.ink, accent: top.accent, foil: top.foil };
    const heading = (aboutOn && copy.volumeHe) || copy.titleHe;
    const long = heading.length > 22;
    const lead = plan.hook !== "none" && copy.hookHe ? `<div class="lead" style="color:${top.accent}">${esc(copy.hookHe)}</div>` : "";
    const title = `<div class="he-title long ${top.foil}" style="font-family:${he.fam};font-weight:${he.w};font-size:${long ? 44 : 62}px">${esc(heading)}</div>`;
    const sub = subtitle ? `<div class="subline" style="color:${top.ink}">${esc(subtitle)}</div>` : "";
    const year = heLine ? `<div class="subline" style="color:${top.ink}">${esc(heLine)}</div>` : "";
    const features = plan.badge.show && copy.badges.length ? `<div class="features" style="color:${low.accent};border-color:${low.accent}">${copy.badges.slice(0, 3).map((b) => `<span>${esc(BADGE_LABEL[b].he)}</span>`).join("<i>◆</i>")}</div>` : "";
    const upper = `${lead}${title}${sub}${year}`;
    // the longer paragraph only when the panel has no list of works to carry it
    const lower = `${pointsHtml(low.ink, low.accent)}${features}${copy.points.length ? "" : aboutHtml(low.ink)}`;
    panel = two
      ? `<div class="panel twotone rich" data-panel style="${panelStyle}">
<div class="half upper" style="background:${p.top}">${upper}</div>
<div class="half" style="background:${p.bottom}">${lower}</div></div>`
      : `<div class="panel rich" data-panel style="${panelStyle}">${upper}${divider(top.accent)}${lower}</div>`;
  } else if (!plain && plan.family === "twotone") {
    panel = `<div class="panel twotone" data-panel style="${panelStyle}${square ? ";flex-direction:row" : ""}">
<div class="half" style="background:${p.top}">
<div class="${titleClass}" style="font-family:${he.fam};font-weight:${he.w};color:${p.ink};font-size:${titleSize(64)}px">${esc(copy.titleHe)}</div>
${subtitle ? `<div class="fit he-sub" style="font-family:${he.fam};font-weight:${Math.min(he.w, 500)};color:${p.ink2};font-size:24px">${esc(subtitle)}</div>` : ""}
${heLine ? `<div class="fit heline" style="color:${p.ink2}">${esc(heLine)}</div>` : ""}
${aboutHtml(p.ink)}
</div>
<div class="half" style="background:${p.bottom}">
${both && copy.titleEn ? `<div class="fit" dir="ltr" style="font-family:${en.fam};font-weight:${en.title};color:${p.light};font-size:40px;line-height:1.05">${esc(copy.titleEn)}</div>` : ""}
${both && plan.show.subtitle && copy.subtitleEn ? `<div class="fit" dir="ltr" style="font-family:${en.fam};font-style:italic;color:${p.light2};font-size:20px;margin-top:4px">${esc(copy.subtitleEn)}</div>` : ""}
${enYear || yearOnly ? `<div class="fit" dir="ltr" style="font-family:${yearFam};font-weight:${yearW};color:${p.gold};font-size:${plan.yearScript ? 52 : 40}px;line-height:1.25;margin-top:4px">${esc(enYear || yearOnly)}</div>` : ""}
${pointsHtml(p.light!, p.gold!)}
${badgeInPanel ? badgeHtml(p.gold!, p.light!, "transparent", false) : ""}
</div></div>`;
  } else if (!plain) {
    const ink = p.ink;
    const ink2 = p.ink2;
    const acc = p.accent;
    const background = "transparent";
    panel = `<div class="panel" data-panel style="${panelStyle};background:${background}">
${kicker}
<div class="${titleClass}" style="font-family:${he.fam};font-weight:${he.w};color:${dark ? acc : ink};font-size:${titleSize(dark || plan.heFont === "bellefair" ? 72 : 62)}px">${esc(copy.titleHe)}</div>
${subtitle ? `<div class="fit he-sub" style="font-family:${he.fam};font-weight:${Math.min(he.w, 500)};color:${ink2};font-size:26px">${esc(subtitle)}</div>` : ""}
${plan.family === "minimal" ? `<div class="rule" style="background:${acc}"></div>` : divider(acc)}
${both && copy.titleEn ? `<div class="fit" dir="ltr" style="font-family:${en.fam};font-weight:${en.title};color:${ink};line-height:1.1;${dark ? "letter-spacing:4px;text-transform:uppercase;font-size:22px" : "font-size:34px"}">${esc(copy.titleEn)}</div>` : ""}
${enYear || yearOnly ? `<div class="fit" dir="ltr" style="font-family:${yearFam};font-weight:${yearW};color:${acc};font-size:${plan.yearScript ? 50 : 44}px;line-height:1.2;margin-top:2px">${esc(enYear || yearOnly)}</div>` : ""}
${heLine ? `<div class="fit heline" style="color:${ink2}">${esc(heLine)}</div>` : ""}
${aboutHtml(ink)}
${pointsHtml(ink2, acc)}
${badgeInPanel ? badgeHtml(acc, ink, "transparent", false) : ""}
</div>`;
  }

  /* the house strip (lot number only once the book is in a catalog) */
  const strip = stripW
    ? `<div class="strip" style="background:${p.strip};color:${p.stripFg}"><div class="lotno">${branding.lotNumber ?? ""}</div><div class="vert">${esc(branding.marks ? "אבות · בית מכירות פומביות" : branding.houseName)}</div>${logo ? `<img class="mark" src="${logo.gold}" alt="">` : "<span></span>"}</div>`
    : "";

  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'">
<style>
${fontsCss}
*{box-sizing:border-box;margin:0;padding:0}
body{width:${W}px;height:${H}px;overflow:hidden;font-family:'Noto Serif Hebrew',serif;background:${p.bg}}
.root{position:relative;width:${W}px;height:${H}px;overflow:hidden}
.fill{position:absolute;left:0;top:0;right:0;bottom:0}
.pic{position:absolute;display:block}
.mag{position:absolute;border:1.5px solid;padding:3px;box-shadow:0 0 0 1px rgba(110,84,32,0.45), 0 10px 22px rgba(20,12,4,0.35);overflow:hidden;z-index:20;display:flex;align-items:center;justify-content:center;box-sizing:content-box}
.mag img{display:block}
.strip{position:absolute;right:0;top:0;bottom:0;width:${STRIP}px;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:18px 0;z-index:30;border-left:1px solid rgba(255,255,255,.14)}
.strip .lotno{font-family:'Bellefair',serif;font-size:22px;line-height:1;min-height:22px}
.strip .vert{writing-mode:vertical-rl;font-size:13px;letter-spacing:5px;white-space:nowrap}
.strip .mark{width:40px;height:auto}
.panel{position:absolute;padding:0 32px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;z-index:10;overflow:hidden}
.panel.twotone{padding:0}
.panel .half{flex:1 1 0;width:100%;height:100%;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 28px;text-align:center;overflow:hidden}
.fit{white-space:nowrap;max-width:100%;line-height:1.05}
.he-sub{margin-top:6px}
.he-title.long{line-height:1.12;max-width:100%;text-wrap:balance;flex-shrink:0}
.heline{margin-top:12px;font-size:16px;font-weight:500}
.kicker{font-family:'Cormorant Garamond',serif;font-size:15px;font-weight:600;letter-spacing:4px;text-transform:uppercase;margin-bottom:10px}
.kicker.he{font-family:'David Libre',serif;letter-spacing:1px;font-size:18px;text-transform:none}
.orn{display:flex;align-items:center;gap:8px;width:64%;margin:12px 0}
.orn i{flex:1;height:1px}.orn b{width:6px;height:6px;transform:rotate(45deg);border:1px solid}.orn s{width:8px;height:8px;transform:rotate(45deg);text-decoration:none}
.rule{width:70px;height:2px;margin:16px 0}
.about{font-family:'David Libre',serif;font-size:17px;line-height:1.35;margin-top:12px;max-width:100%;flex-shrink:0}
.points{list-style:none;font-family:'David Libre',serif;font-weight:700;font-size:16px;line-height:1.5;margin-top:12px;max-width:100%;flex-shrink:0}
.points i{font-style:normal;font-size:9px;vertical-align:middle}
.rich .points{font-size:19px;line-height:1.55}
.rich .about{font-size:18px}
.about p{margin-top:8px;text-wrap:balance}.about p:first-child{margin-top:0}
.rich .points li{margin-top:5px}
.panel.twotone.rich .half{height:auto;min-height:0;flex:1 1 auto;padding-top:14px;padding-bottom:14px}
.panel.twotone.rich .half.upper{flex:0 0 auto;padding-top:30px;padding-bottom:22px}
.lead{font-family:'Bona Nova SC','David Libre',serif;font-weight:700;font-size:29px;line-height:1.18;max-width:100%;text-wrap:balance;margin-bottom:10px;flex-shrink:0}
.subline{font-family:'David Libre',serif;font-size:21px;line-height:1.25;margin-top:6px;max-width:100%;flex-shrink:0}
.volume{display:flex;align-items:center;gap:12px;font-weight:700;font-size:27px;margin:4px 0 4px;white-space:nowrap;flex-shrink:0}
.volume i{display:block;width:34px;height:1px}
.features{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px 10px;font-family:'Suez One',serif;font-size:19px;line-height:1.2;margin-top:18px;padding:10px 4px 0;border-top:1px solid;max-width:100%;flex-shrink:0}
.features i{font-style:normal;font-size:8px;opacity:.8}
.foil-ink{background:linear-gradient(180deg,#8E2226 0%,#5C1519 55%,#3A0D10 100%);-webkit-background-clip:text;background-clip:text;color:transparent;padding-bottom:3px}
.foil-gold{background:linear-gradient(180deg,#FBEDBB 0%,#E0BC62 50%,#A9812E 100%);-webkit-background-clip:text;background-clip:text;color:transparent;padding-bottom:3px}
.tagrow{position:absolute;display:flex;justify-content:center;z-index:24}
.tag{font-family:'David Libre',serif;font-weight:700;font-size:17px;line-height:1;color:#F6EBCB;background:#2A1A12;border:1px solid;border-radius:20px;padding:6px 16px;white-space:nowrap;box-shadow:0 4px 10px rgba(30,16,6,.4)}
.emblem{width:120px;height:auto;margin:12px 0 10px}
.badge{width:112px;height:112px;border-radius:50%;border:1px solid;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;margin-top:18px;padding:8px;text-align:center;flex-shrink:0}
.badge .b1{font-family:'Suez One',serif;font-size:16px;line-height:1.1}
.badge .b2{font-family:'Cormorant Garamond',serif;font-style:italic;font-size:13px}
.badge.seal{margin:0;border:3px double rgba(255,255,255,.7);box-shadow:0 8px 16px rgba(40,10,6,.4);transform:rotate(-8deg)}
.onimage{position:absolute;z-index:21}
.bar{position:absolute;height:40px;display:flex;align-items:center;justify-content:center;gap:14px;padding:0 14px;z-index:25;white-space:nowrap;overflow:hidden}
.bar .bhe{font-family:'David Libre',serif;font-weight:700;font-size:18px;color:#F4EDE0}
.bar .ben{font-family:'Cormorant Garamond',serif;font-style:italic;font-size:17px}
.ribbon{position:absolute;left:-74px;top:58px;width:360px;height:46px;transform:rotate(-40deg);display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:28;box-shadow:0 6px 14px rgba(60,20,10,.35);white-space:nowrap}
.ribbon .r1{font-family:'Suez One',serif;font-size:16px;color:#fff;line-height:1.1;max-width:230px}
.ribbon .r2{font-family:'Playfair Display',serif;font-style:italic;font-size:11px;color:#F3DDD0}
.lines{position:absolute;left:0;top:0;z-index:19;pointer-events:none}
</style></head><body><div class="root">
${bg}
${imgs}
${lines ? `<svg class="lines" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${lines}</svg>` : ""}
${mags}
${bar}
${badgeOnImage}
${ribbon}
${panel}
${strip}
</div></body></html>`;
}

/**
 * Runs inside the rendering page (through the automation protocol; the page itself has no script): shrinks texts that
 * do not fit their box, shrinks a panel that is taller than its area, and reports what could not be made to fit.
 * Kept as source text so it is exactly what runs.
 */
export const FIT_SCRIPT = `(async () => {
  const els = [...document.querySelectorAll('.fit,.fitline,.bar span,.ribbon div,.badge div,.strip div,.about,.points li,.he-title,.lead,.volume span,.features span,.subline,.tag')];
  await Promise.all(els.map(el => { const c = getComputedStyle(el); return document.fonts.load(c.fontStyle + ' ' + c.fontWeight + ' ' + c.fontSize + ' ' + c.fontFamily, el.textContent).catch(() => {}); }));
  await document.fonts.ready;
  const warnings = [];
  const inner = (par) => { const cs = getComputedStyle(par); return par.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 6; };
  const shrink = (el, box, min) => { let fs = parseFloat(getComputedStyle(el).fontSize); while (el.scrollWidth > box && fs > min) { fs -= 1; el.style.fontSize = fs + 'px'; } return el.scrollWidth <= box; };
  for (const el of document.querySelectorAll('.fit')) if (!shrink(el, inner(el.parentElement), 11)) { el.style.whiteSpace = 'normal'; warnings.push('טקסט ארוך נשבר לשורות: ' + el.textContent.slice(0, 60)); }
  for (const el of document.querySelectorAll('.fitline')) { const max = parseFloat(getComputedStyle(el).maxWidth) || (el.parentElement.clientWidth - 160); if (!shrink(el, max, 10)) warnings.push('כיתוב ארוך מדי: ' + el.textContent.slice(0, 60)); }
  const tall = document.querySelector('[data-panel].twotone.rich');
  if (tall) { let guard = 0; const up = tall.querySelector('.upper'); while (up && up.getBoundingClientRect().height > tall.clientHeight * 0.55 && guard++ < 20) for (const el of up.querySelectorAll('.he-title,.lead,.subline')) el.style.fontSize = (parseFloat(getComputedStyle(el).fontSize) * 0.95) + 'px'; }
  for (const box of document.querySelectorAll('[data-panel] .half:not(.upper), [data-panel]:not(.twotone)')) {
    let guard = 0;
    while (box.scrollHeight > box.clientHeight + 1 && guard++ < 30) for (const el of box.querySelectorAll('.fit,.badge,.about,.points,.he-title.long,.lead,.subline,.volume,.features')) { const s = getComputedStyle(el); if (el.classList.contains('badge')) { el.style.width = el.style.height = (parseFloat(s.width) * 0.93) + 'px'; } else el.style.fontSize = (parseFloat(s.fontSize) * 0.94) + 'px'; }
    if (box.scrollHeight > box.clientHeight + 1) warnings.push('לוח הטקסט צפוף מדי');
  }
  const rect = (e) => e.getBoundingClientRect();
  const hit = (a, b) => a.left < b.right - 2 && a.right > b.left + 2 && a.top < b.bottom - 2 && a.bottom > b.top + 2;
  const panel = document.querySelector('[data-panel]');
  const strip = document.querySelector('.strip');
  const mags = [...document.querySelectorAll('[data-mag]')];
  for (const m of mags) { if (panel && hit(rect(m), rect(panel))) warnings.push('התקריב מכסה חלק מלוח הטקסט'); if (strip && hit(rect(m), rect(strip))) warnings.push('התקריב מכסה את פס המיתוג'); }
  if (mags.length > 1 && hit(rect(mags[0]), rect(mags[1]))) warnings.push('שני התקריבים חופפים');
  const badge = document.querySelector('[data-badge]');
  if (badge && mags.some(m => hit(rect(badge), rect(m)))) { badge.remove(); warnings.push('התגית הוסרה מהתמונה כדי לא לכסות תקריב'); }
  return [...new Set(warnings)];
})()`;
