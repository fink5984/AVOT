import { BidspiritClient, INTERNAL, OFFICIAL } from "./client";
import { currencyCode, currencySign, PlatformError, type NewSellerInput, type RemoteSeller, type NewSaleInput, type Operation, type RemoteCategory, type RemoteLot, type RemoteSale, type SalesPlatform } from "./platform";

import { randomBytes } from "node:crypto";

/*
 * Bidspirit's answers into the platform shapes. The reference documents only some of the internal API's answers, so
 * every parser accepts the documented shape and otherwise fails with a "contract" error: nothing is guessed, and a
 * field that is not in the answer stays unknown (null) instead of being assumed.
 */

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : null);

function contract(operation: Operation, what: string, outcomeUnknown = false): never {
  throw new PlatformError("contract", `מבנה התשובה של ביטספיריט לא מוכר: ${what}`, { operation, outcomeUnknown });
}

/** picture names: an array, or a comma separated string */
function names(v: unknown): string[] | null {
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  return null;
}

export function parseLot(raw: unknown): RemoteLot | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id);
  const itemIndex = text(raw.itemIndex);
  if (!id || itemIndex === null) return null;
  const images = "imageNames" in raw ? names(raw.imageNames) : "imagesListStr" in raw ? names(raw.imagesListStr) : null;
  return { id, itemIndex, fields: raw, images };
}

export function parseSale(raw: unknown): RemoteSale | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id);
  if (!id) return null;
  // internal: auctionDays[].startDate; official: days[].date
  const list = Array.isArray(raw.auctionDays) ? raw.auctionDays : Array.isArray(raw.days) ? raw.days : [];
  const day = isRecord(list[0]) ? list[0] : null;
  const state = text(raw.state);
  // internal: publishedToPortal, and a sale that left "PENDING" has been in front of the public; official: published
  const published =
    typeof raw.published === "boolean" ? raw.published : typeof raw.publishedToPortal === "boolean" ? raw.publishedToPortal || (state !== null && state !== "PENDING") : null;
  const currency = text(raw.currency);
  return {
    id,
    number: text(raw.number) ?? text(raw.auctionNumber),
    name: text(raw.name) ?? text(raw.mainLangName),
    currency: currency ? currencyCode(currency) : null,
    published,
    catalogPublished: state === null ? null : state !== "PENDING",
    state,
    date: text(raw.date) ?? (day ? (text(day.startDate) ?? text(day.date)) : null),
  };
}

/** The whole lot as flat form fields, the way the admin interface sends it. */
export function flattenFields(raw: Rec): { values: Record<string, string>; dropped: string[] } {
  const values: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") values[k] = String(v);
    else if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) values[k] = v.join(",");
    else dropped.push(k);
  }
  return { values, dropped };
}

/** the kind of catalog this house chooses when it opens a sale in the console */
const SALE_CONTENT_TYPE = "ART";

/*
 * The sellers list answers as a table without column names. These positions were identified on the real server (the
 * first column is the number an item carries as its seller). A row that does not look like this stops the read.
 */
const SELLER_COLUMNS = { id: 0, approval: 1, email: 2, firstName: 3, lastName: 4, phone: 9, vatRule: 40 };
/* The platform adds columns at the end of a row over time (56, then 57): the count is only a floor, and what says that
   the columns did not move is what stands in the ones read - a number, and the two codes. */
const SELLER_MIN_COLUMNS = 56;
const PAGE = 200;

export function parseSellerRow(row: unknown): RemoteSeller | null {
  if (!Array.isArray(row) || row.length < SELLER_MIN_COLUMNS) return null;
  const cell = (i: number) => (row[i] === null || row[i] === undefined ? "" : String(row[i]));
  if (!/^\d+$/.test(cell(SELLER_COLUMNS.id)) || !/^[A-Z_]+$/.test(cell(SELLER_COLUMNS.approval)) || !/^[A-Z_]+$/.test(cell(SELLER_COLUMNS.vatRule))) return null;
  return { id: cell(SELLER_COLUMNS.id), firstName: cell(SELLER_COLUMNS.firstName), lastName: cell(SELLER_COLUMNS.lastName), email: cell(SELLER_COLUMNS.email), phone: cell(SELLER_COLUMNS.phone) };
}

const address = (name: string, nameDisplay: string, extra: object) => JSON.stringify({ name, nameDisplay, ...extra });

/** a new seller exactly as the console saves one (captured), without a commission record: that is not ours to guess */
function newSellerForm(i: NewSellerInput): Record<string, string> {
  return {
    newUser: "true", approvalState: "APPROVED", isEmailEditable: "true", isSeller: "true", politicallyExposed: "false", skip3dsCheck: "false",
    autoPaymentEnabled: "false", ignorePurchases: "false", sellerCode: "", externalId: "", preferredDelivery: "", useCompanyDetailsInDocs: "false",
    notes: i.notes, phoneCountryCode: "", secondPhoneCountryCode: "", preferredLang: "he", company: "", taxNumber: "", hasExtraSellerFields: "false",
    allowInvitations: "false", email: i.email, firstName: i.firstName, lastName: i.lastName, phone: i.phone, secondPhone: "",
    residenceJson: address("residence", "כתובת מגורים", { city: "", address: "", zipCode: "", countryCode: "IL", stateCode: "", country: "ישראל" }),
    shippingJson: address("shipping", "כתובת למשלוח", { withRecipientName: true, recipientName: "", city: "", address: "", zipCode: "", countryCode: "", stateCode: "", country: null }),
    sellerVatRule: i.vatRule, sellerSelfInvoiceRequired: "false", exemptedFromTax: "false", noDefaultSelfPayment: "false",
  };
}

/** what the admin console sends along with a lot (taken from a flow that created lots on the real server) */
const LOT_TARGET = { catalogType: "AUCTION", categoryToUpdateType: "auction" };
const NEW_LOT = {
  newLot: "true",
  isHidden: "false",
  viewOnly: "false",
  removedFromAuction: "false",
  hiddenInPortal: "false",
  largeDisplay: "false",
  isGem: "false",
  workInProgress: "false",
  eroticContent: "false",
  criminalContent: "false",
  tags: "",
};

export class BidspiritAdapter implements SalesPlatform {
  constructor(readonly client: BidspiritClient) {}

  async listSales(): Promise<RemoteSale[]> {
    if (this.client.hasToken) {
      const r = await this.client.official(OFFICIAL.auctions, { size: "500" });
      if (!Array.isArray(r.auctions)) contract("listSales", "auctions אינו רשימה");
      return r.auctions.map(parseSale).filter((x): x is RemoteSale => !!x);
    }
    const r = await this.client.internal(INTERNAL.getAll);
    if (!Array.isArray(r)) contract("listSales", "רשימת המכירות אינה רשימה");
    return r.map(parseSale).filter((x): x is RemoteSale => !!x);
  }

  async getSale(saleId: string): Promise<RemoteSale | null> {
    if (this.client.hasToken) {
      const r = await this.client.official(OFFICIAL.auction, { auctionId: saleId });
      return parseSale(r.auction);
    }
    // the connected account only lists its own house's sales: a sale that is not there is not ours
    const own = (await this.listSales()).find((s) => s.id === saleId);
    if (!own) return null;
    const full = parseSale(await this.client.internal(INTERNAL.getFull, { auctionId: saleId }));
    if (!full || full.id !== saleId) contract("getSale", "פרטי המכירה אינם תואמים למזהה שנשלח");
    return { ...own, ...Object.fromEntries(Object.entries(full).filter(([, v]) => v !== null)) } as RemoteSale;
  }

  /**
   * With a token: the documented official API. Without one: the way the admin console opens a sale (its requests were
   * captured from the real console) - open an empty sale, then save its details and its day. Only a sale that was not
   * there before is ever written to. It is not hidden (unless asked) and not published to the portal.
   */
  async createSale(input: NewSaleInput): Promise<string> {
    if (this.client.hasToken) {
      const r = await this.client.official(OFFICIAL.saveAuction, { mainLangName: input.name, number: input.number, date: input.date, time: input.time, currency: input.currency });
      const id = text(r.auctionId);
      if (!id) contract("createSale", "לא הוחזר auctionId", true);
      return id;
    }
    const before = new Set((await this.listSales()).map((s) => s.id));
    const answer = await this.client.internal(INTERNAL.createAuction, { catalogContentType: SALE_CONTENT_TYPE });
    const id = await this.openedSale(answer, before);
    try {
      await this.fillSale(id, input);
    } catch (err) {
      const kind = err instanceof PlatformError ? err.kind : "contract";
      const why = err instanceof PlatformError ? err.message : "תקלה לא צפויה";
      throw new PlatformError(kind, `נפתחה בביטספיריט מכירה חדשה (מזהה ${id}) אבל הפרטים שלה לא הושלמו: ${why}. השלימו אותה בביטספיריט וקשרו אליה, או מחקו אותה לפני ניסיון נוסף.`, { operation: "createSale", outcomeUnknown: true, saleId: id });
    }
    return id;
  }

  /** the answer of "create" is not documented: whatever it names must be a sale that did not exist a moment ago */
  private async openedSale(answer: unknown, before: Set<string>): Promise<string> {
    const named = isRecord(answer) ? text((isRecord(answer.auction) ? answer.auction : answer).id) : text(answer);
    const added = (await this.listSales()).map((s) => s.id).filter((id) => !before.has(id));
    if (named && !before.has(named) && (added.includes(named) || !added.length)) return named;
    if (added.length === 1) return added[0]!;
    contract("createSale", "לא ניתן לזהות איזו מכירה נפתחה. בדקו ברשימת המכירות", true);
  }

  private async fillSale(id: string, input: NewSaleInput) {
    const full = await this.client.internal(INTERNAL.getFull, { auctionId: id });
    if (!isRecord(full) || text(full.id) !== id) contract("createSale", "המכירה החדשה לא נקראה");
    const days = Array.isArray(full.auctionDays) ? full.auctionDays.filter(isRecord) : [];
    const day = days.find((d) => text(d.id) === text(full.currentAuctionDayId)) ?? days[0];
    if (!day || !text(day.id)) contract("createSale", "במכירה החדשה אין יום מכירה");

    // like the console: the whole object goes back (the house's defaults stay), with what we set on top
    const { dateSortValue: _derived, ...sale } = flattenFields(full).values;
    await this.client.internal(INTERNAL.updateAuction, {
      ...sale,
      id,
      justCreated: "true",
      ended: "false",
      firstLotExpireTimeStr: "",
      mainLangName: input.name,
      auctionNumber: input.number,
      currency: currencySign(input.currency),
      auctionDate: input.date,
      auctionTime: input.time,
      auctionHidden: String(!!input.hidden),
      publishedToPortal: "false",
    });
    await this.client.internal(INTERNAL.saveAuctionDay, { ...flattenFields(day).values, auctionId: id, mainLangName: input.name, startDate: input.date, startTime: input.time, hiddenInPortal: String(!!input.hidden) });

    const saved = await this.getSale(id);
    const wrong = [
      saved?.name !== input.name && "השם",
      saved?.number !== input.number && "המספר",
      saved?.currency !== input.currency && "המטבע",
      saved?.date !== input.date && "התאריך",
      saved?.published !== false && "מצב הפרסום",
    ].filter(Boolean);
    if (wrong.length) contract("createSale", `בקריאה חוזרת לא תואמים: ${wrong.join(", ")}`);
  }

  async listLots(saleId: string): Promise<RemoteLot[]> {
    const r = await this.client.internal(INTERNAL.catalog, { auctionId: saleId });
    if (!isRecord(r) || !Array.isArray(r.items)) contract("getCatalog", "הקטלוג חזר ללא רשימת items");
    const lots = r.items.map(parseLot);
    if (lots.some((l) => !l)) contract("getCatalog", "פריט בקטלוג חזר ללא id או itemIndex");
    return lots as RemoteLot[];
  }

  /** One lot can only be read by its number; a lot that was renumbered is looked up in the whole catalog. */
  async getLot(saleId: string, lotId: string, itemIndex?: string): Promise<RemoteLot | null> {
    if (itemIndex) {
      const r = await this.client.internal(INTERNAL.lotByIndex, { auctionId: saleId, itemIndex });
      if (r !== null) {
        const lot = parseLot(isRecord(r) ? r.lot : null);
        if (!lot) contract("getLot", "פרטי הפריט חזרו ללא lot.id / lot.itemIndex");
        if (lot.id === lotId) return lot;
      }
    }
    return (await this.listLots(saleId)).find((l) => l.id === lotId) ?? null;
  }

  async saveLot(saleId: string, values: Record<string, string>, existing: RemoteLot | null): Promise<string> {
    const base = existing ? flattenFields(existing.fields).values : {};
    const form: Record<string, string> = { ...(existing ? base : NEW_LOT), ...LOT_TARGET, ...values, auctionId: saleId };
    if (values.currency) form.currency = currencySign(values.currency);
    // never "new" on an update, whatever the lot read back happens to carry
    if (existing) delete form.newLot;
    if (existing) form.id = existing.id;
    else delete form.id;
    const r = await this.client.internal(INTERNAL.saveLot, form);
    const saved = isRecord(r) ? (isRecord(r.lot) ? r.lot : r) : null;
    const id = saved ? text(saved.id) : null;
    if (id) return id;
    if (existing) return existing.id;
    contract("createLot", "הפריט נשמר אך לא הוחזר מזהה", true);
  }

  async moveLot(saleId: string, lotId: string, itemIndex: number): Promise<Record<string, string>> {
    const r = await this.client.internalGet(INTERNAL.moveLot, { auctionId: saleId, lotId, itemIndex: String(itemIndex) });
    const out: Record<string, string> = {};
    if (isRecord(r)) for (const [id, n] of Object.entries(r)) if (typeof n === "string" || typeof n === "number") out[id] = String(n);
    return out;
  }

  async deleteLot(saleId: string, lotId: string) {
    await this.client.internalGet(INTERNAL.removeLot, { auctionId: saleId, lotId });
  }

  async uploadImage(fileName: string, bytes: Buffer): Promise<string> {
    const r = await this.client.uploadBinary(fileName, bytes);
    const path = isRecord(r) ? text(r.uploadedFile) : null;
    if (!path) contract("uploadImage", "לא הוחזר uploadedFile", true);
    if (path.includes(",")) contract("uploadImage", "נתיב הקובץ שהוחזר מכיל פסיק", true);
    return path;
  }

  async attachImage(lotId: string, uploadedFile: string): Promise<string[]> {
    const r = await this.client.internal(INTERNAL.addToLot, { lotId, filesPaths: uploadedFile, keepOriginalAngle: "false" });
    const added = names(r);
    if (!added?.length) contract("attachImage", "לא הוחזרו שמות התמונות החדשות", true);
    return added;
  }

  async moveImage(lotId: string, name: string, index: number) {
    await this.client.internal(INTERNAL.setImageInd, { lotId, imageName: name, ind: String(index) });
  }

  async removeImage(lotId: string, name: string) {
    await this.client.internal(INTERNAL.removeImage, { lotId, imageName: name });
  }

  async listCategories(saleId: string): Promise<RemoteCategory[]> {
    const r = await this.client.internal(INTERNAL.categories, { catalogType: LOT_TARGET.catalogType, catalogId: saleId });
    if (!Array.isArray(r)) return [];
    return r.flatMap((c) => {
      if (!isRecord(c)) return [];
      const id = text(c.id);
      const name = text(c.name) ?? text(c.mainLangName);
      return id && name ? [{ id, name }] : [];
    });
  }

  async listSellers(saleId: string): Promise<RemoteSeller[]> {
    const pageSessionKey = `${this.client.houseCode}_${randomBytes(5).toString("hex")}`;
    const all: RemoteSeller[] = [];
    for (let skip = 0; skip < 5000; skip += PAGE) {
      const requestId = text(await this.client.internal(INTERNAL.searchUsers, { pageSessionKey, searchFieldsOptions: JSON.stringify({ token: "" }), list: "sellers", context: `auction:${saleId}`, sortField: "name", descOrder: "false", lang: "he", skip: String(skip), limit: String(PAGE) }));
      if (!requestId) contract("listSellers", "החיפוש לא החזיר מזהה בקשה");
      let result: unknown = null;
      for (let i = 0; i < 30 && !result; i++) {
        if (i) await new Promise((r) => setTimeout(r, 700));
        result = await this.client.internalGet(INTERNAL.searchResult, { pageSessionKey, requestId });
      }
      if (!isRecord(result) || !Array.isArray(result.users)) contract("listSellers", "תוצאת החיפוש לא התקבלה");
      const page = result.users.map(parseSellerRow);
      if (page.some((s) => !s)) contract("listSellers", "מבנה רשימת המוכרים השתנה");
      all.push(...(page as RemoteSeller[]));
      if (result.users.length < PAGE) break;
    }
    return all;
  }

  /** The answer of the save is not documented: the new seller is the one that was not in the list before. */
  async createSeller(saleId: string, input: NewSellerInput): Promise<string> {
    const before = new Set((await this.listSellers(saleId)).map((s) => s.id));
    const answer = await this.client.internal(INTERNAL.saveUser, newSellerForm(input));
    const user = isRecord(answer) ? (isRecord(answer.user) ? answer.user : answer) : null;
    const named = user ? text(user.id) : null;
    if (named && !before.has(named)) return named;
    const added = (await this.listSellers(saleId)).filter((s) => !before.has(s.id) && s.firstName === input.firstName && s.lastName === input.lastName);
    if (added.length === 1) return added[0]!.id;
    contract("createSeller", "לא ניתן לזהות את המוכר שנפתח. בדקו ברשימת המוכרים לפני ניסיון נוסף", true);
  }

  async setSeller(lotId: string, sellerId: string) {
    await this.client.internal(INTERNAL.setSeller, { lotIds: lotId, sellerId });
  }

  async setTags(saleId: string, lotId: string, tags: string[]) {
    await this.client.internal(INTERNAL.setTags, { catalogType: LOT_TARGET.catalogType, catalogId: saleId, lotIds: lotId, tags: tags.join(",") });
  }
}
