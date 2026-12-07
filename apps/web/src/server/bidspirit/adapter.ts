import { BidspiritClient, INTERNAL, OFFICIAL } from "./client";
import { currencyCode, currencySign, PlatformError, type NewSaleInput, type Operation, type RemoteCategory, type RemoteLot, type RemoteSale, type SalesPlatform } from "./platform";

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
  const days = Array.isArray(raw.days) && isRecord(raw.days[0]) ? raw.days[0] : null;
  return {
    id,
    number: text(raw.number),
    name: text(raw.name) ?? text(raw.mainLangName),
    currency: text(raw.currency) ? currencyCode(text(raw.currency)!) : null,
    published: typeof raw.published === "boolean" ? raw.published : null,
    state: text(raw.state),
    date: text(raw.date) ?? (days ? text(days.date) : null),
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
   * Only through the official API, whose request and answer are documented. The internal /admin/auctions/create takes
   * a single parameter and its answer and the follow-up settings are unknown, so it is deliberately not used.
   */
  async createSale(input: NewSaleInput): Promise<string> {
    if (!this.client.hasToken) throw new PlatformError("rejected", "יצירת מכירה אפשרית רק דרך ה-API הרשמי (לא הוגדר טוקן). אפשר ליצור את המכירה בביטספיריט ולקשר אותה כאן.", { operation: "createSale" });
    const r = await this.client.official(OFFICIAL.saveAuction, { mainLangName: input.name, number: input.number, date: input.date, time: input.time, currency: input.currency });
    const id = text(r.auctionId);
    if (!id) contract("createSale", "לא הוחזר auctionId", true);
    return id;
  }

  async listLots(saleId: string): Promise<RemoteLot[]> {
    const r = await this.client.internal(INTERNAL.catalog, { auctionId: saleId });
    if (!isRecord(r) || !Array.isArray(r.lots)) contract("getCatalog", "הקטלוג חזר ללא רשימת lots");
    const lots = r.lots.map(parseLot);
    if (lots.some((l) => !l)) contract("getCatalog", "פריט בקטלוג חזר ללא id או itemIndex");
    return lots as RemoteLot[];
  }

  async getLot(saleId: string, lotId: string): Promise<RemoteLot | null> {
    const r = await this.client.internal(INTERNAL.lotInfo, { auctionId: saleId, lotId });
    if (r === null) return null;
    const lot = parseLot(isRecord(r) ? r.lot : null);
    if (!lot) contract("getLot", "פרטי הפריט חזרו ללא lot.id / lot.itemIndex");
    return lot;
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
    const r = await this.client.internal(INTERNAL.categories, { catalogType: "auction", catalogId: saleId });
    if (!Array.isArray(r)) return [];
    return r.flatMap((c) => {
      if (!isRecord(c)) return [];
      const id = text(c.id);
      const name = text(c.name) ?? text(c.mainLangName);
      return id && name ? [{ id, name }] : [];
    });
  }

  async setTags(saleId: string, lotId: string, tags: string[]) {
    await this.client.internal(INTERNAL.setTags, { catalogType: "auction", catalogId: saleId, lotIds: lotId, tags: tags.join(",") });
  }
}
