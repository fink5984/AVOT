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
  const logoH = round2(innerH * (withBarcode ? 0.22 : 0.27));
  const logoW = round2(clamp(logoH * 1.4, 8, innerW * 0.34));
  if (innerW > logoW * 2.4) items.push({ kind: "image", role: "logo", x: m, y, w: logoW, h: logoH, ...(c.house ? { logo: c.house } : {}) } as LayoutItem);
  y += logoH + gap * 0.5;
  // the text is one block under it, centred: name (large), address lines, phone - one size, an even tight pitch
  const lines = addressLines(c.address || "אין כתובת");
  const rows: { t: string; kind: "name" | "line" | "phone" }[] = [{ t: c.recipient, kind: "name" }, ...lines.map((t) => ({ t, kind: "line" as const }))];
  if (c.phone) {
    const latin = !HEBREW.test(c.address || c.recipient);
    // brackets and spaces are tidied; in Hebrew the number stands alone (a Hebrew word beside a "+" number scrambles the order)
    const phone = c.phone.replace(/[()]/g, "").replace(/\s+/g, " ").trim();
    rows.push({ t: latin ? `Tel ${phone}` : phone, kind: "phone" });
  }
  const availH = h - m - barH - (withBarcode ? gap : 0) - y;
  const NAME = 1.3;
  const PITCH = 1.34;
  const units = rows.reduce((acc, r) => acc + (r.kind === "name" ? NAME : 1), 0);
  const size = clamp((availH / (units * PITCH + 0.5)), 2.8, 6.4);
  const sizeOf = (k: string) => (k === "name" ? size * NAME : size);
  const pitchOf = (k: string) => round2(sizeOf(k) * PITCH);
  const extra = round2(size * 0.25);
  const blockH = rows.reduce((acc, r) => acc + pitchOf(r.kind), 0) + extra * (c.phone ? 2 : 1);
  let by = y + Math.max(0, (availH - blockH) / 2);
  for (const r of rows) {
    if (r.kind === "phone") by += extra;
    items.push(text(r.kind === "name" ? "title" : r.kind === "phone" ? "number" : "subtitle", r.t, m, by, innerW, pitchOf(r.kind), sizeOf(r.kind), 2.4, r.kind !== "line", 1, "center"));
    by += pitchOf(r.kind);
    if (r.kind === "name") by += extra;
  }
  if (withBarcode) items.push({ kind: "barcode", code: c.code, x: m, y: round2(h - m - barH), w: round2(innerW), h: barH, moduleMmMin: 0.25, moduleMmMax: 0.5, quietModules: 10 });
  // the shared type list only names the three calibrated label types: this one is drawn like a book label
  return { widthMm: w, heightMm: h, type: "BOOK", items };
}
