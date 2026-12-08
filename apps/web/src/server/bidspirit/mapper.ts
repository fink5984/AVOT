import { createHash } from "node:crypto";
import { segmentsFor, trimSegments, type Segment } from "@/lib/rich-text";
import { toHtml } from "./html";

/*
 * AVOT's published form of a lot -> the Bidspirit fields. Pure: the input is what source.ts read, the output is the
 * exact data a run freezes, compares and sends.
 *
 * Only the fields listed in MANAGED_FIELDS are ever written. Everything else on the platform (second language,
 * estimates, reserve, commissions, hidden flags ...) is read and sent back unchanged.
 */

export interface PictureRef {
  /** "a:<assetId>" photo | "c:<cropId>" close-up | "d:<designId>" designed cover */
  key: string;
  fingerprint: string;
  kind: "photo" | "crop" | "cover";
  storageKey: string;
  /** the view rotation set in AVOT, applied on top of the file's EXIF orientation */
  rotation: number;
  inventoryItemId: string | null;
  label: string;
}

export interface SourceLot {
  /** the platform seller of the lot's consignor, when a person linked one */
  sellerId?: string | null;
  lotId: string;
  lotNumber: number;
  title: string | null;
  description: string | null;
  /** bold / underline of the description, as AVOT keeps it */
  descriptionFormat?: Segment[] | null;
  author: string | null;
  condition: string | null;
  /** USD, "150.00" */
  price: string | null;
  categoryName: string | null;
  tags: string[];
  members: { itemId: string; inventoryNumber: string; title: string }[];
  images: PictureRef[];
}

export interface LotPayload {
  v: 1;
  lotId: string;
  lotNumber: number;
  title: string;
  /** platform field -> value; "" clears it */
  fields: Record<string, string>;
  /** in display order; the first is the main picture */
  images: PictureRef[];
  members: { itemId: string; inventoryNumber: string; title: string }[];
  tags: string[];
}

export const MANAGED_FIELDS = {
  itemIndex: "מספר לוט",
  mainLangName: "כותרת",
  mainLangDesc: "תיאור",
  mainLangAuthor: "מחבר",
  mainLangConditionReport: "מצב",
  startPrice: "מחיר פתיחה",
  currency: "מטבע",
  categoryId: "קטגוריה",
  internalCatalogNumber: "מספרי מלאי",
  sellerId: "מוכר",
  largeDisplay: "תצוגה גדולה",
} as const;
export type ManagedField = keyof typeof MANAGED_FIELDS;
export const fieldLabel = (f: string) => MANAGED_FIELDS[f as ManagedField] ?? f;

/** AVOT keeps lot prices in USD */
export const AVOT_CURRENCY = "USD";

/** one-line fields are sent as plain text; the description and condition as HTML (html.ts) */
// a run of spaces is one space: the platform keeps it that way (seen on a title), so that is what is sent
export const plain = (s: string | null | undefined) => (s ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t ]+/g, " ").replace(/ $/gm, "").trim();

export const priceValue = (price: string | null) => (price === null ? "" : String(Number(price)));

export interface MapOptions {
  sendCondition: boolean;
  /** every item is shown in the platform's large view */
  largeDisplay?: boolean;
  /** AVOT category name -> the platform's category id (matched by name in the linked sale) */
  categoryIds: Map<string, string>;
}

/** "מצב", "במצב", "מצבו" - not "מצבה" (a tombstone, a common subject of these books) */
export const SAYS_CONDITION = /(^|[^א-ת])(וב|ו|ה|ב)?מצב(ו|ם|ן)?($|[^א-ת])/;

export function mapLot(s: SourceLot, o: MapOptions): LotPayload {
  const categoryId = s.categoryName ? o.categoryIds.get(s.categoryName.trim()) : undefined;
  const fields: Record<string, string> = {
    itemIndex: String(s.lotNumber),
    mainLangName: plain(s.title),
    mainLangDesc: toHtml(trimSegments(segmentsFor(s.description, s.descriptionFormat))),
    mainLangAuthor: plain(s.author),
    startPrice: priceValue(s.price),
    currency: AVOT_CURRENCY,
    // every book of a combined lot: it says which books to pull from the warehouse
    internalCatalogNumber: s.members.map((m) => m.inventoryNumber).join(", "),
  };
  // once only: a description that speaks of the condition is the text people edit and approve, so the separate field is
  // sent EMPTY (which also clears an older note already there); the book's notes go only when the description says nothing
  if (o.sendCondition) fields.mainLangConditionReport = SAYS_CONDITION.test(plain(s.description)) ? "" : toHtml([{ t: plain(s.condition) }]);
  // no match: the category on the platform is left alone
  if (categoryId) fields.categoryId = categoryId;
  if (o.largeDisplay) fields.largeDisplay = "true";
  if (s.sellerId) fields.sellerId = s.sellerId;
  return { v: 1, lotId: s.lotId, lotNumber: s.lotNumber, title: fields.mainLangName!, fields, images: s.images, members: s.members, tags: s.tags };
}

/** Changes exactly when something that is sent changes (not on internal edits, timestamps or file locations). */
export function payloadHash(p: LotPayload): string {
  const data = [
    Object.entries(p.fields).sort(([a], [b]) => a.localeCompare(b)),
    p.images.map((i) => [i.key, i.fingerprint]),
    p.members.map((m) => m.itemId),
    [...p.tags].sort(),
  ];
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
