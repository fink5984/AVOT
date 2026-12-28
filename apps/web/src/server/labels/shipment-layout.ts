import { LOGO_ASPECT, type LabelLayout, type LabelProfile, type LayoutItem, type LayoutText } from "@avot/shared";

/**
 * The parcel sticker. Its content and design live here (the book / shelf / column designs live in the shared package);
 * it uses the same stock, typeface and margins as the other labels and goes through the same rasteriser, ZPL writer and
 * Windows-driver path, so it prints on the same label printer.
 */
export interface ShipmentLabel {
  type: "SHIPMENT";
  /** the barcode value: the shipment number */
  code: string;
  /** null: a sticker printed on its own, with no shipment behind it */
  number: number | null;
  recipient: string;
  address: string;
  phone: string;
  books: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * Top to bottom: [logo · "משלוח 123 · 3 ספרים"] [recipient name, large] [address, up to three lines] [phone] [barcode of
 * the shipment number]. Every height is a share of the label, so one design fits any stock; texts shrink to fit their boxes.
 */
export function shipmentLayout(c: ShipmentLabel, stock: { widthMm: number; heightMm: number }, p: LabelProfile): LabelLayout {
  const { widthMm: w, heightMm: h } = stock;
  const m = p.marginMm;
  const innerW = w - 2 * m;
  const innerH = h - 2 * m;
  const gap = p.gapMm;
  const headH = round2(clamp(innerH * 0.2, 4.5, 9));
  const barH = round2(clamp(innerH * 0.2, 5, 9));
  const bodyH = innerH - headH - barH - 2 * gap;
  const nameH = round2(bodyH * 0.34);
  const phoneH = round2(bodyH * 0.2);
  const addrH = round2(bodyH - nameH - phoneH);
  const items: LayoutItem[] = [];
  let y = m;
  const logoW = round2(headH * LOGO_ASPECT);
  let headX = m;
  let headW = innerW;
  if (innerW > logoW * 2.4) {
    items.push({ kind: "image", role: "logo", x: m, y, w: logoW, h: headH });
    headX = m + logoW + gap;
    headW = innerW - logoW - gap;
  }
  const text = (role: LayoutText["role"], t: string, x: number, boxY: number, boxW: number, boxH: number, sizeMm: number, minSizeMm: number, bold: boolean, maxLines: number, align: LayoutText["align"], valign: LayoutText["valign"] = "middle"): LayoutText => ({
    kind: "text", role, text: t, x: round2(x), y: round2(boxY), w: round2(boxW), h: round2(boxH), sizeMm: round2(sizeMm), minSizeMm, bold, align, valign, maxLines, font: p.fontStyle,
  });
  items.push(text("number", c.number === null ? (c.books > 1 ? `משלוח · ${c.books} ספרים` : "משלוח") : `משלוח ${c.number}${c.books > 1 ? ` · ${c.books} ספרים` : ""}`, headX, y, headW, headH, clamp(headH * 0.62, 2.6, 5), 2.4, true, 1, "right"));
  y += headH + gap;
  items.push(text("title", c.recipient, m, y, innerW, nameH, clamp(nameH * 0.78, 3, 8), 3, true, 1, "right"));
  y += nameH;
  items.push(text("subtitle", c.address || "אין כתובת", m, y, innerW, addrH, clamp(addrH * 0.34, 2.6, 4.2), 2.2, false, 3, "right", "top"));
  y += addrH;
  if (c.phone) items.push(text("number", `טלפון ${c.phone}`, m, y, innerW, phoneH, clamp(phoneH * 0.7, 2.6, 4.4), 2.4, true, 1, "right"));
  y += phoneH + gap;
  items.push({ kind: "barcode", code: c.code, x: m, y: round2(y), w: round2(innerW), h: barH, moduleMmMin: 0.25, moduleMmMax: 0.5, quietModules: 10 });
  // the shared type list only names the three calibrated label types: this one is drawn like a book label
  return { widthMm: w, heightMm: h, type: "BOOK", items };
}
