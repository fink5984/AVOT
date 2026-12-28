import { LOGO_ASPECT, type LabelLayout, type LabelProfile, type LayoutItem, type LayoutText } from "@avot/shared";

/**
 * The parcel sticker. Its content and design live here (the book / shelf / column designs live in the shared package);
 * it uses the same stock, typeface and margins as the other labels and goes through the same rasteriser, ZPL writer and
 * Windows-driver path, so it prints on the same label printer.
 */
export interface ShipmentLabel {
  type: "SHIPMENT";
  /** the barcode value (a shipment sticker only) */
  code: string;
  /** null: a sticker printed on its own, with no shipment behind it */
  number: number | null;
  recipient: string;
  address: string;
  phone: string;
  books: number;
  /** the auction house the sticker belongs to (its logo is drawn): "avot", "tavin" ... */
  house?: string | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const HEBREW = /[\u0590-\u05FF]/;
/** a text with no Hebrew letter reads left to right: it sits on the left edge */
// the text block is centred under the logo, whatever the language
const alignFor = (_t: string): LayoutText["align"] => "center";

/**
 * The address as separate lines - street, then city with state and zip, then the country. An address already written in
 * lines (a line break) is kept as it is; one written on a single line with commas ("street, city, state, zip, country")
 * is split by its shape.
 */
export function addressLines(address: string): string[] {
  if (/\n/.test(address)) return address.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 4);
  const parts = address.split(",").map((x) => x.trim()).filter(Boolean);
  const n = parts.length;
  if (n <= 3) return parts;
  const country = parts[n - 1]!;
  if (n === 4) return [parts[0]!, /\d/.test(parts[2]!) ? `${parts[1]} ${parts[2]}` : `${parts[1]}, ${parts[2]}`, country];
  return [parts.slice(0, n - 4).join(", "), `${parts[n - 4]}, ${parts[n - 3]} ${parts[n - 2]}`, country];
}

/**
 * Top row: the house logo and the recipient name beside it, large. Below: the address (large, up to three lines) and the
 * phone (large, apart on its own line). Hebrew text is right-aligned, English text left-aligned. A sticker with a shipment
 * number also carries its barcode at the bottom; a sticker on its own has none (nothing would ever scan it). Every height
 * is a share of the label, so one design fits any stock; texts shrink to fit their boxes.
 */
export function shipmentLayout(c: ShipmentLabel, stock: { widthMm: number; heightMm: number }, p: LabelProfile): LabelLayout {
  const { widthMm: w, heightMm: h } = stock;
  // a small margin: the printer already leaves its own border, and everything on this sticker is meant to be large
  const m = Math.min(p.marginMm, 1.6);
  const innerW = w - 2 * m;
  const innerH = h - 2 * m;
  const gap = p.gapMm;
  const withBarcode = c.number !== null;
  const barH = withBarcode ? round2(clamp(innerH * 0.16, 4, 8)) : 0;
  const items: LayoutItem[] = [];
  const text = (role: LayoutText["role"], t: string, x: number, boxY: number, boxW: number, boxH: number, sizeMm: number, minSizeMm: number, bold: boolean, maxLines: number, align: LayoutText["align"], valign: LayoutText["valign"] = "middle"): LayoutText => ({
    kind: "text", role, text: t, x: round2(x), y: round2(boxY), w: round2(boxW), h: round2(boxH), sizeMm: round2(sizeMm), minSizeMm, bold, align, valign, maxLines, font: p.fontStyle,
  });
  let y = m;
  // the logo is a design mark of its own, alone in the top-left corner: it never shares a line with the text
  const logoH = round2(innerH * (withBarcode ? 0.24 : 0.3));
  const logoW = round2(clamp(logoH * 1.4, 8, innerW * 0.34));
  const hasLogo = innerW > logoW * 2.4;
  if (hasLogo) items.push({ kind: "image", role: "logo", x: m, y, w: logoW, h: logoH, ...(c.house ? { logo: c.house } : {}) } as LayoutItem);
  // the name sits in the logo's own band, at the logo's height, centred in what is left of the width
  const nameX = hasLogo ? m + logoW + gap * 2 : m;
  const nameW = hasLogo ? innerW - logoW - gap * 2 : innerW;
  items.push(text("title", c.recipient, nameX, y, nameW, logoH, clamp(logoH * 0.5, 3.6, 8), 3, true, 2, "center"));
  y += logoH + gap * 0.5;
  // under the band: the address lines and the phone - one size, an even tight pitch, centred
  const lines = addressLines(c.address || "אין כתובת");
  const rows: { t: string; kind: "line" | "phone" }[] = lines.map((t) => ({ t, kind: "line" as const }));
  if (c.phone) {
    const latin = !HEBREW.test(c.address || c.recipient);
    // brackets and spaces are tidied; in Hebrew the number stands alone (a Hebrew word beside a "+" number scrambles the order)
    const phone = c.phone.replace(/[()]/g, "").replace(/\s+/g, " ").trim();
    rows.push({ t: latin ? `Tel ${phone}` : phone, kind: "phone" });
  }
  const availH = h - m - barH - (withBarcode ? gap : 0) - y;
  const PITCH = 1.34;
  const size = clamp(availH / (rows.length * PITCH + 0.5), 2.8, 6.4);
  const pitch = round2(size * PITCH);
  const extra = round2(size * 0.25);
  const blockH = pitch * rows.length + (c.phone ? extra : 0);
  let by = y + Math.max(0, (availH - blockH) / 2);
  for (const r of rows) {
    if (r.kind === "phone") by += extra;
    items.push(text(r.kind === "phone" ? "number" : "subtitle", r.t, m, by, innerW, pitch, size, 2.4, r.kind === "phone", 1, "center"));
    by += pitch;
  }
  if (withBarcode) items.push({ kind: "barcode", code: c.code, x: m, y: round2(h - m - barH), w: round2(innerW), h: barH, moduleMmMin: 0.25, moduleMmMax: 0.5, quietModules: 10 });
  // the shared type list only names the three calibrated label types: this one is drawn like a book label
  return { widthMm: w, heightMm: h, type: "BOOK", items };
}
