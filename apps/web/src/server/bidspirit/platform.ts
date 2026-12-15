/*
 * What the synchronization needs from ANY external sales platform. The sync, the diff, the readiness rules and the
 * screens speak only this; Bidspirit's URLs and field names stay inside adapter.ts / client.ts. Another platform is a
 * second implementation of SalesPlatform and a second field mapper.
 */

/** every kind of request the integration is able to make. There is no "delete sale / lot", bids, billing or publish. */
export const OPERATIONS = [
  "login",
  "listSales",
  "getSale",
  "createSale",
  "getCatalog",
  "getLot",
  "createLot",
  "updateLot",
  "hideLot",
  "deleteLot",
  "moveLot",
  "uploadImage",
  "attachImage",
  "orderImages",
  "removeImage",
  "listCategories",
  "setTags",
  "listSellers",
  "createSeller",
  "setSeller",
] as const;
export type Operation = (typeof OPERATIONS)[number];

export interface RemoteSale {
  id: string;
  /** the house's own (commercial) sale number */
  number: string | null;
  name: string | null;
  currency: string | null;
  /** null = the answer did not say */
  published: boolean | null;
  state: string | null;
  /**
   * The CATALOG is published: the admin console's "Publish catalog" button moves the sale from PENDING to READY (and onward to
   * LIVE / ENDED). "published" above is only the announcement on the portal, which is on while the catalog is still closed.
   * null = the answer did not say.
   */
  catalogPublished: boolean | null;
  date: string | null;
}

export interface RemoteLot {
  id: string;
  itemIndex: string;
  /** the platform's own fields, as received */
  fields: Record<string, unknown>;
  /** picture names in display order; null = the answer did not carry them */
  images: string[] | null;
}

export interface RemoteCategory {
  id: string;
  name: string;
}

const CURRENCY_SIGNS: Record<string, string> = { $: "USD", "₪": "ILS", "€": "EUR", "£": "GBP" };

/** Bidspirit writes a currency as its sign ("$", seen on the real server); everything inside AVOT uses the code */
export const currencyCode = (v: string) => CURRENCY_SIGNS[v.trim()] ?? v.trim().toUpperCase();
export const currencySign = (code: string) => Object.entries(CURRENCY_SIGNS).find(([, c]) => c === code)?.[0] ?? code;

export interface NewSaleInput {
  name: string;
  number: string;
  date: string;
  time: string;
  currency: string;
  /** hidden from the public until the house shows it (the live trial's own sale) */
  hidden?: boolean;
}

export interface RemoteSeller {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

export const VAT_RULES = ["EXEMPTED_FROM_VAT", "SHOULD_ADD_VAT"] as const;

export interface NewSellerInput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  notes: string;
  vatRule: (typeof VAT_RULES)[number];
}

export interface SalesPlatform {
  listSales(): Promise<RemoteSale[]>;
  getSale(saleId: string): Promise<RemoteSale | null>;
  createSale(input: NewSaleInput): Promise<string>;
  listLots(saleId: string): Promise<RemoteLot[]>;
  /** `itemIndex` = the number the lot most likely has: a platform may only be able to read one lot by it */
  getLot(saleId: string, lotId: string, itemIndex?: string): Promise<RemoteLot | null>;
  /** `existing` = the lot as it is now: everything in it that AVOT does not manage is sent back unchanged */
  saveLot(saleId: string, values: Record<string, string>, existing: RemoteLot | null): Promise<string>;
  /**
   * Gives the lot this number and lets the platform shift the lots in between, as the admin console does. Returns the
   * numbers of every lot that changed (lot id -> number).
   */
  moveLot(saleId: string, lotId: string, itemIndex: number): Promise<Record<string, string>>;
  /** removes the item from the sale for good */
  deleteLot(saleId: string, lotId: string): Promise<void>;
  uploadImage(fileName: string, bytes: Buffer): Promise<string>;
  /** attaches an uploaded file at the end of the lot's pictures and returns the new names */
  attachImage(lotId: string, uploadedFile: string): Promise<string[]>;
  moveImage(lotId: string, name: string, index: number): Promise<void>;
  removeImage(lotId: string, name: string): Promise<void>;
  listCategories(saleId: string): Promise<RemoteCategory[]>;
  setTags(saleId: string, lotId: string, tags: string[]): Promise<void>;
  /** the house's sellers; `saleId` = any of its sales (the platform lists sellers in the context of one) */
  listSellers(saleId: string): Promise<RemoteSeller[]>;
  /** returns the new seller's id */
  createSeller(saleId: string, input: NewSellerInput): Promise<string>;
  setSeller(lotId: string, sellerId: string): Promise<void>;
}

export type PlatformErrorKind =
  /** network, timeout, 5xx: worth trying again later */
  | "temporary"
  | "rate_limit"
  /** wrong credentials, no permission, session could not be renewed */
  | "auth"
  /** a two-step verification code is needed */
  | "mfa"
  /** the platform's client version moved on */
  | "stale_client"
  /** the platform understood and refused */
  | "rejected"
  /** the answer does not look like what we know: never guessed around */
  | "contract"
  /** writing is switched off here */
  | "writes_disabled";

export class PlatformError extends Error {
  constructor(
    readonly kind: PlatformErrorKind,
    message: string,
    readonly opts: { retryAfterMs?: number; /** a write whose effect is unknown: look before doing it again */ outcomeUnknown?: boolean; operation?: Operation; /** a sale that was opened and not completed */ saleId?: string } = {},
  ) {
    super(message);
    this.name = "PlatformError";
  }
}

/** errors that stop a whole run until a person fixes the connection */
export const needsPerson = (e: unknown) => e instanceof PlatformError && (e.kind === "auth" || e.kind === "mfa" || e.kind === "stale_client" || e.kind === "writes_disabled");
