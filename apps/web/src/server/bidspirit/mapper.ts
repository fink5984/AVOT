import { createHash } from "node:crypto";
import { segmentsFor, trimSegments, type Segment } from "@/lib/rich-text";
import { toHtml } from "./html";

/*
 * AVOT's published form of a lot -> the Bidspirit fields. Pure: the input is what source.ts read, the output is the
 * exact data a run freezes, compares and sends.
 *
 * Only the fields listed in MANAGED_FIELDS are ever written. Everything else on the platform (a second language AVOT never had,
 * estimates, reserve, commissions, a hidden flag set only there ...) is read and sent back unchanged.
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
  /** a person chose the tags */
  tagsManual?: boolean;
  /** hidden / shown by a person; null or absent = never set, the platform's own setting stays */
  hidden?: boolean | null;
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
  /** the English of the lot (platform's second language); null = never had any: the platform's field is left alone */
  english?: { title: string; description: string; format: Segment[] | null } | null;
  /** USD, "150.00" */
  price: string | null;
  categoryName: string | null;
  tags: string[];
  members: { itemId: string; inventoryNumber: string; title: string }[];
  images: PictureRef[];
}

export interface LotPayload {
  /** the tags were chosen by a person in AVOT: they replace what is on the platform */
  tagsManual?: boolean;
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
  secondLangName: "כותרת באנגלית",
  secondLangDesc: "תיאור באנגלית",
  startPrice: "מחיר פתיחה",
  currency: "מטבע",
  categoryId: "קטגוריה",
  internalCatalogNumber: "מספרי מלאי",
  sellerId: "מוכר",
  largeDisplay: "תצוגה גדולה",
  isHidden: "פריט מוסתר",
} as const;
export type ManagedField = keyof typeof MANAGED_FIELDS;
export const fieldLabel = (f: string) => MANAGED_FIELDS[f as ManagedField] ?? f;

/**
 * The house's decision: catalog 9 (opened 2026-12-08) and every catalog opened after it put the headline inside the
 * description. Older catalogs keep the separate title, so nothing of theirs is sent again.
 */
export const HEADLINE_IN_DESCRIPTION_FROM = new Date("2026-12-08T00:00:00Z");
export const headlineInDescription = (catalog: { createdAt: Date }) => catalog.createdAt >= HEADLINE_IN_DESCRIPTION_FROM;

/** AVOT keeps lot prices in USD */
export const AVOT_CURRENCY = "USD";

/** one-line fields are sent as plain text; the description and condition as HTML (html.ts) */
// a run of spaces is one space: the platform keeps it that way (seen on a title), so that is what is sent
export const plain = (s: string | null | undefined) => (s ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t ]+/g, " ").replace(/ $/gm, "").trim();

export const priceValue = (price: string | null) => (price === null ? "" : String(Number(price)));

export interface MapOptions {
  /** every item is shown in the platform's large view */
  largeDisplay?: boolean;
  /**
   * The title is sent as the first line of the description, bold, and the platform's title field is sent EMPTY: the
   * platform's list shows a title of its own field in plain letters, and the bold of a description that has no title.
   */
  headlineInDescription?: boolean;
  /** AVOT category name -> the platform's category id (matched by name in the linked sale) */
  categoryIds: Map<string, string>;
}

export function mapLot(s: SourceLot, o: MapOptions): LotPayload {
  const categoryId = s.categoryName ? o.categoryIds.get(s.categoryName.trim()) : undefined;
  const title = plain(s.title);
  // the platform's title field and description, of one language
  const published = (headline: string, text: string | null, format: Segment[] | null | undefined) => {
    const description = toHtml(trimSegments(segmentsFor(text, format)));
    if (!o.headlineInDescription || !headline) return { name: headline, description };
    // one empty line under the headline; the space keeps the words apart where the platform drops line breaks (its list)
    return { name: "", description: [toHtml([{ t: headline, b: true }]), description].filter(Boolean).join(" <br /><br />") };
  };
  const { name, description } = published(title, s.description, s.descriptionFormat);
  const fields: Record<string, string> = {
    itemIndex: String(s.lotNumber),
    mainLangName: name,
    mainLangDesc: description,
    // the house decided: the author is not sent (the platform shows it before the title). It goes EMPTY, so an author that
    // was sent before is cleared from the lot the next time it is updated.
    mainLangAuthor: "",
    startPrice: priceValue(s.price),
    currency: AVOT_CURRENCY,
    // every book of a combined lot: it says which books to pull from the warehouse
    internalCatalogNumber: s.members.map((m) => m.inventoryNumber).join(", "),
  };
  // the house's decision (for now): the condition is only what the approved description says. The platform's separate
  // field is sent EMPTY, which also clears a note that was put there before.
  fields.mainLangConditionReport = "";
  if (s.english) {
    const en = published(plain(s.english.title), s.english.description, s.english.format);
    fields.secondLangName = en.name;
    fields.secondLangDesc = en.description;
  }
  // no match: the category on the platform is left alone
  if (categoryId) fields.categoryId = categoryId;
  if (o.largeDisplay) fields.largeDisplay = "true";
  if (s.sellerId) fields.sellerId = s.sellerId;
  // only a lot somebody hid or showed here: an untouched lot keeps exactly the data it had (and is not sent again)
  if (s.hidden === true || s.hidden === false) fields.isHidden = String(s.hidden);
  return { v: 1, lotId: s.lotId, lotNumber: s.lotNumber, title, fields, images: s.images, members: s.members, tags: s.tags, tagsManual: !!s.tagsManual };
}

/** Changes exactly when something that is sent changes (not on internal edits, timestamps or file locations). */
export function payloadHash(p: LotPayload): string {
  const data = [
    Object.entries(p.fields).sort(([a], [b]) => a.localeCompare(b)),
    p.images.map((i) => [i.key, i.fingerprint]),
    p.members.map((m) => m.itemId),
    [...p.tags].sort(),
    // frozen: changing it (or anything else here for unchanged data) would send every uploaded lot again, which the
    // house does not want on a release (see the guard test in test/bidspirit.test.ts)
    3,
  ];
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
