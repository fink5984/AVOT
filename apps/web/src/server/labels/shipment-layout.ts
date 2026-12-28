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
const alignFor = (t: string): LayoutText["align"] => (HEBREW.test(t) ? "right" : "left");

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
  const topH = round2(innerH * (withBarcode ? 0.26 : 0.3));
  const rest = innerH - topH - barH - (withBarcode ? 3 : 2) * gap;
  const phoneH = round2(rest * 0.27);
  const addrH = round2(rest - phoneH);
  const items: LayoutItem[] = [];
  const text = (role: LayoutText["role"], t: string, x: number, boxY: number, boxW: number, boxH: number, sizeMm: number, minSizeMm: number, bold: boolean, maxLines: number, align: LayoutText["align"], valign: LayoutText["valign"] = "middle"): LayoutText => ({
    kind: "text", role, text: t, x: round2(x), y: round2(boxY), w: round2(boxW), h: round2(boxH), sizeMm: round2(sizeMm), minSizeMm, bold, align, valign, maxLines, font: p.fontStyle,
  });
  let y = m;
  // the logo sits at the left edge; the name takes the rest of the row
  const logoW = round2(clamp(topH * 1.25, 8, innerW * 0.34));
  let nameX = m;
  let nameW = innerW;
  if (innerW > logoW * 2.4) {
    items.push({ kind: "image", role: "logo", x: m, y, w: logoW, h: topH, ...(c.house ? { logo: c.house } : {}) } as LayoutItem);
    nameX = m + logoW + gap * 1.5;
    nameW = innerW - logoW - gap * 1.5;
  }
  items.push(text("title", c.recipient, nameX, y, nameW, topH, clamp(topH * 0.5, 3.6, 8.5), 3, true, 2, alignFor(c.recipient)));
  y += topH + gap;
  const address = c.address || "אין כתובת";
  items.push(text("subtitle", address, m, y, innerW, addrH, clamp(addrH * 0.3, 3.4, 5.6), 2.8, false, 3, alignFor(address), "top"));
  y += addrH + gap;
  if (c.phone) {
    // the number is its own left-to-right run, so the plus sign and the brackets never jump
    const latin = !HEBREW.test(c.address || c.recipient);
    items.push(text("number", `${latin ? "Tel" : "טלפון"}  \u2066${c.phone}\u2069`, m, y, innerW, phoneH, clamp(phoneH * 0.62, 3.4, 5.6), 2.8, true, 1, latin ? "left" : "right"));
  }
  y += phoneH + gap;
  if (withBarcode) items.push({ kind: "barcode", code: c.code, x: m, y: round2(y), w: round2(innerW), h: barH, moduleMmMin: 0.25, moduleMmMax: 0.5, quietModules: 10 });
  // the shared type list only names the three calibrated label types: this one is drawn like a book label
  return { widthMm: w, heightMm: h, type: "BOOK", items };
}
