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
  const m = p.marginMm;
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
  const logoH = round2(innerH * (withBarcode ? 0.17 : 0.2));
  const logoW = round2(clamp(logoH * 1.25, 6, innerW * 0.3));
  if (innerW > logoW * 2.4) items.push({ kind: "image", role: "logo", x: m, y, w: logoW, h: logoH, ...(c.house ? { logo: c.house } : {}) } as LayoutItem);
  y += logoH + gap;
  // the text is one clean block under it, on one edge: name, address lines, phone
  const nameH = round2(innerH * 0.17);
  items.push(text("title", c.recipient, m, y, innerW, nameH, clamp(nameH * 0.62, 3.4, 7), 3, true, 1, "center"));
  y += nameH;
  // body: the address lines and the phone share ONE size and an even line pitch, as one block set in the middle of what is
  // left under the header - so the eye reads name, then address, then phone, with the same rhythm
  const lines = addressLines(c.address || "אין כתובת");
  const rows: { t: string; bold: boolean; latin: boolean }[] = lines.map((t) => ({ t, bold: false, latin: !HEBREW.test(t) }));
  if (c.phone) {
    const latin = !HEBREW.test(c.address || c.recipient);
    rows.push({ t: `${latin ? "Tel" : "טלפון"} ${c.phone}`, bold: true, latin });
  }
  const bodyTop = y + gap * 2;
  const bodyH = innerH + m - bodyTop - barH - (withBarcode ? gap : 0);
  const size = clamp(Math.min(innerH * 0.088, (bodyH / (rows.length + 0.5)) / 1.45), 2.8, 4.8);
  const pitch = round2(size * 1.5);
  const phoneGap = c.phone && rows.length > 1 ? round2(size * 0.5) : 0;
  const blockH = pitch * rows.length + phoneGap;
  let by = bodyTop + Math.max(0, (bodyH - blockH) / 2);
  rows.forEach((r, i) => {
    if (r.bold && i > 0) by += phoneGap;
    items.push(text(r.bold ? "number" : "subtitle", r.t, m, by, innerW, pitch, size, 2.4, r.bold, 1, "center"));
    by += pitch;
  });
  if (withBarcode) items.push({ kind: "barcode", code: c.code, x: m, y: round2(h - m - barH), w: round2(innerW), h: barH, moduleMmMin: 0.25, moduleMmMax: 0.5, quietModules: 10 });
  // the shared type list only names the three calibrated label types: this one is drawn like a book label
  return { widthMm: w, heightMm: h, type: "BOOK", items };
}
