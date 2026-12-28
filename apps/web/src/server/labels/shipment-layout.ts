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
  // two columns: the text on its reading side, the logo - a design mark of its own - on the other side, so the label is
  // balanced and the logo never shares a line with the text
  const rtl = HEBREW.test(c.address || c.recipient);
  const logoW = round2(clamp(innerW * 0.27, 10, 34));
  const hasLogo = innerW > logoW * 2.2;
  const colGap = gap * 2.5;
  const textW = hasLogo ? innerW - logoW - colGap : innerW;
  const textX = hasLogo && rtl ? m + logoW + colGap : m;
  const availH = innerH - barH - (withBarcode ? gap : 0);
  if (hasLogo) {
    const logoH = round2(Math.min(availH, logoW * 1.1));
    items.push({ kind: "image", role: "logo", x: rtl ? m : m + innerW - logoW, y: round2(m + (availH - logoH) / 2), w: logoW, h: logoH, ...(c.house ? { logo: c.house } : {}) } as LayoutItem);
  }
  // the text is one block on one edge: name, address lines, phone - one rhythm, set in the middle of the height
  const lines = addressLines(c.address || "אין כתובת");
  const rows: { t: string; kind: "name" | "line" | "phone"; latin: boolean }[] = [{ t: c.recipient, kind: "name", latin: !HEBREW.test(c.recipient) }, ...lines.map((t) => ({ t, kind: "line" as const, latin: !HEBREW.test(t) }))];
  if (c.phone) {
    const latin = !HEBREW.test(c.address || c.recipient);
    rows.push({ t: `${latin ? "Tel" : "טלפון"} ${c.phone}`, kind: "phone", latin });
  }
  const size = clamp(Math.min(innerH * 0.1, availH / (rows.length + 1.2) / 1.5), 2.8, 5.2);
  const sizeOf = (k: string) => (k === "name" ? size * 1.4 : size);
  const pitchOf = (k: string) => round2(sizeOf(k) * 1.5);
  const extra = round2(size * 0.45); // a little air after the name and before the phone
  const blockH = rows.reduce((acc, r) => acc + pitchOf(r.kind), 0) + extra * (c.phone ? 2 : 1);
  let by = m + Math.max(0, (availH - blockH) / 2);
  for (const r of rows) {
    if (r.kind === "phone") by += extra;
    items.push(text(r.kind === "name" ? "title" : r.kind === "phone" ? "number" : "subtitle", r.t, textX, by, textW, pitchOf(r.kind), sizeOf(r.kind), 2.4, r.kind !== "line", 1, r.latin ? "left" : "right"));
    by += pitchOf(r.kind);
    if (r.kind === "name") by += extra;
  }
  if (withBarcode) items.push({ kind: "barcode", code: c.code, x: m, y: round2(h - m - barH), w: round2(innerW), h: barH, moduleMmMin: 0.25, moduleMmMax: 0.5, quietModules: 10 });
  // the shared type list only names the three calibrated label types: this one is drawn like a book label
  return { widthMm: w, heightMm: h, type: "BOOK", items };
}
