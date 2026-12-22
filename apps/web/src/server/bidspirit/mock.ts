import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Transport } from "./client";

/*
 * A Bidspirit that lives inside AVOT. It answers the same URLs with the same request formats and answer envelopes as
 * the reference describes, so the real client and adapter run unchanged against it - only the transport differs. It
 * keeps its sales in a JSON file (survives a restart) and can be told to fail in the ways a real server does.
 *
 * It proves that AVOT behaves correctly against the ASSUMED contract. It cannot prove the contract itself.
 */

export type FaultKind =
  /** HTTP 500, nothing happened */
  | "http500"
  /** the connection drops before the request is handled */
  | "network"
  /** the request is handled and the answer is lost */
  | "lost_response"
  /** the request is handled and the answer is an HTML page with status 200 (seen on the real platform) */
  | "not_json"
  | "rate_limit"
  | "session_expired"
  | "mfa"
  | "stale_client"
  /** a business refusal */
  | "reject"
  /** the request succeeds but a long text is cut on the way in */
  | "corrupt";

export interface MockFault {
  /** part of the path, e.g. "saveAuctionLot", "uploadFileFromBinaryData" */
  op: string;
  kind: FaultKind;
  /** how many matching requests fail */
  times: number;
  /** matching requests that pass before the failing ones */
  after?: number;
}

export interface MockLot {
  id: number;
  imageNames: string[];
  [field: string]: unknown;
}

export interface MockSale {
  id: number;
  number: string;
  name: string;
  currency: string;
  published: boolean;
  state: string;
  date: string;
  time: string;
  lots: MockLot[];
  categories: { id: number; name: string }[];
  /** hidden from the public until the house shows it */
  hidden?: boolean;
}

export interface MockState {
  seq: number;
  sales: MockSale[];
  sessions: string[];
  sellers?: { id: number; firstName: string; lastName: string; email: string; phone: string }[];
  /** the results of started searches */
  searches?: Record<string, { skip: number; limit: number }>;
  mfaRequired: boolean;
  /** uploaded, not yet attached files */
  uploads: Record<string, { sha256: string; size: number }>;
  /** "<lotId>/<name>" -> sha256 of the picture */
  pictures: Record<string, string>;
  faults: MockFault[];
  /** requests handled, by path */
  calls: Record<string, number>;
}

export const MOCK_MFA_CODE = "123456";
export const MOCK_BAD_PASSWORD = "wrong";

export function freshState(): MockState {
  return {
    seq: 1000,
    sales: [{ id: 227, number: "45", name: "מכירת ניסיון (סימולציה)", currency: "USD", published: false, state: "PENDING", date: "2027-01-10", time: "19:00", lots: [], categories: [] }],
    sessions: [],
    sellers: [{ id: 900, firstName: "מוכר", lastName: "קיים", email: "", phone: "050-0000000" }],
    mfaRequired: false,
    uploads: {},
    pictures: {},
    faults: [],
    calls: {},
  };
}

export interface MockStore {
  read(): MockState;
  write(s: MockState): void;
}

export function memoryStore(initial: MockState = freshState()): MockStore {
  let state = initial;
  return { read: () => state, write: (s) => (state = s) };
}

export function fileStore(file: string): MockStore {
  return {
    read() {
      if (!existsSync(file)) return freshState();
      return JSON.parse(readFileSync(file, "utf8")) as MockState;
    },
    write(s) {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(s));
      renameSync(tmp, file);
    },
  };
}

const reply = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init, headers: { "content-type": "application/json", ...init.headers } });
/** like the real server, an empty result is left out of the answer altogether */
const ok = (response: unknown, headers: Record<string, string> = {}) => reply(response === null ? {} : { response }, { headers });
const fail = (errorType: string, message: string) => reply({ response: { errorType, message } });

function takeFault(state: MockState, pathname: string): FaultKind | null {
  const f = state.faults.find((x) => x.times > 0 && pathname.includes(x.op));
  if (!f) return null;
  if (f.after && f.after > 0) {
    f.after--;
    return null;
  }
  f.times--;
  state.faults = state.faults.filter((x) => x.times > 0);
  return f.kind;
}

const saleOf = (s: MockState, id: string | null) => s.sales.find((x) => String(x.id) === id);
const lotOf = (s: MockState, id: string | null) => s.sales.flatMap((x) => x.lots).find((x) => String(x.id) === id);
const lotView = ({ imageNames, ...l }: MockLot) => ({ ...l, imagesListStr: imageNames.join(","), imagesBase: String(l.id), imageSeq: imageNames.length });
const dayId = (x: MockSale) => x.id + 100_000;
/** an auction as the admin interface lists it */
const adminSale = (x: MockSale) => ({
  id: x.id,
  auctionNumber: x.number,
  mainLangName: x.name,
  currency: x.currency === "USD" ? "$" : x.currency,
  publishedToPortal: x.published,
  auctionHidden: !!x.hidden,
  state: x.state,
  currentAuctionDayId: dayId(x),
  auctionDays: [{ id: dayId(x), ind: 1, auctionId: x.id, startDate: x.date, startTime: x.time }],
  itemsCount: x.lots.length,
});

/** Handles one request against the state (mutates it). */
function handle(state: MockState, url: URL, method: string, headers: Record<string, string>, body: string | Uint8Array | undefined): Response {
  const pathname = url.pathname.replace(/^\/api/, "").replace(/\.api$/, "");

  if (pathname.startsWith("/thirdparty/v1/server/")) {
    const op = pathname.slice("/thirdparty/v1/server/".length);
    if (!headers.authorization?.startsWith("Bearer ")) return reply({ response: { success: false, errorCode: "UNAUTHORIZED", errorMessage: "missing token" } }, { status: 401 });
    const view = (x: MockSale) => ({ id: x.id, number: x.number, name: x.name, currency: x.currency, published: x.published, state: x.state, days: [{ index: 1, date: x.date, time: x.time }], lotsCount: x.lots.length });
    if (op === "meta/whoami") return ok({ success: true, house: "mock" });
    if (op === "auctions/list") return ok({ success: true, count: state.sales.length, auctions: state.sales.map(view) });
    if (op === "auctions/get") {
      const sale = saleOf(state, url.searchParams.get("auctionId"));
      return sale ? ok({ success: true, auction: view(sale) }) : reply({ response: { success: false, errorCode: "NOT_FOUND", errorMessage: "no such auction" } }, { status: 404 });
    }
    if (op === "auctions/saveAuction" && method === "POST") {
      const input = JSON.parse(String(body)) as Record<string, string>;
      if (!input.date || !input.time) return reply({ response: { success: false, errorCode: "MISSING_FIELD", errorMessage: "date and time are required" } }, { status: 400 });
      const sale: MockSale = { id: ++state.seq, number: input.number ?? "", name: input.mainLangName ?? "", currency: input.currency ?? "ILS", published: false, state: "PENDING", date: input.date, time: input.time, lots: [], categories: [] };
      state.sales.push(sale);
      return ok({ success: true, auctionId: sale.id });
    }
    return reply({ response: { success: false, errorCode: "NOT_FOUND", errorMessage: "unknown" } }, { status: 404 });
  }

  const params = typeof body === "string" ? new URLSearchParams(body) : url.searchParams;
  const p = (k: string) => params.get(k);

  if (pathname === "/html/adminConsole/") return new Response("<html></html>", { headers: { "content-type": "text/html", "set-cookie": `JSESSIONID=${randomUUID()}; Path=/; HttpOnly` } });
  if (pathname === "/system/settings/getPublicSettings") return ok({ localId: "mock-local", version: "1.0.0" });

  const token = /JSESSIONID=([0-9a-f-]+)/.exec(headers.cookie ?? "")?.[1];
  if (pathname === "/admin/system/sessions/create") {
    if (!token || !p("user") || !p("password") || p("password") === MOCK_BAD_PASSWORD) return ok(null);
    state.sessions = [...state.sessions.slice(-5), token];
    return ok({ user: { email: p("user"), fullName: "מנהל סימולציה", mfaDevice: "PHONE" }, mfaSessionExpired: state.mfaRequired }, { "set-cookie": "SystemIdentity=mock-device; Path=/; HttpOnly" });
  }

  const signedIn = !!token && state.sessions.includes(token);
  if (signedIn && pathname === "/admin/system/sessions/mfa/sendMfaCodeToAdmin") return p("via") === "sms" ? ok(null) : fail("VALIDATION", "unknown way to send");
  if (signedIn && (pathname === "/admin/system/sessions/mfa/checkAdminTotpMfaCode" || pathname === "/admin/system/sessions/mfa/checkAdminPhoneMfaCode")) {
    if (p("code") !== MOCK_MFA_CODE) return ok(false);
    state.mfaRequired = false;
    return ok(true);
  }
  // as the real server does: until the code is entered, an admin call is simply "not signed in"
  if (pathname === "/admin/system/sessions/check") return ok(signedIn && !state.mfaRequired ? { user: { fullName: "מנהל סימולציה" } } : null);
  if (!signedIn || state.mfaRequired) return fail("SESSION_ENDED", "Admin session has ended");

  switch (pathname) {
    case "/admin/auctions/get/getAll":
      return ok(state.sales.map(adminSale));
    case "/admin/auctions/get/getFull": {
      const sale = saleOf(state, p("auctionId"));
      return ok(sale ? adminSale(sale) : null);
    }
    case "/admin/auctions/create": {
      if (!p("catalogContentType")) return fail("VALIDATION", "catalogContentType is required");
      // an empty sale with the house's defaults
      const sale: MockSale = { id: ++state.seq, number: "", name: "", currency: "ILS", published: false, state: "PENDING", date: "", time: "", lots: [], categories: [], hidden: true };
      state.sales.push(sale);
      return ok(adminSale(sale));
    }
    case "/admin/auctions/update/updateDetails": {
      const sale = saleOf(state, p("id"));
      if (!sale) return fail("NOT_FOUND", "no such auction");
      Object.assign(sale, { name: p("mainLangName") ?? "", number: p("auctionNumber") ?? "", currency: p("currency") === "$" ? "USD" : (p("currency") ?? ""), published: p("publishedToPortal") === "true", hidden: p("auctionHidden") === "true" });
      return ok(null);
    }
    case "/admin/auctions/days/save": {
      const sale = saleOf(state, p("auctionId"));
      if (!sale || p("id") !== String(dayId(sale))) return fail("NOT_FOUND", "no such auction day");
      Object.assign(sale, { date: p("startDate") ?? "", time: p("startTime") ?? "" });
      return ok(null);
    }
    case "/admin/auctions/catalog/getCatalogDataForAuction": {
      const sale = saleOf(state, p("auctionId"));
      return sale ? ok({ categories: sale.categories, leadingBids: {}, items: sale.lots.map(lotView), soldBids: {}, users: [] }) : fail("NOT_FOUND", "no such auction");
    }
    case "/admin/auctions/catalog/search/getItemInfoByIndex": {
      const lot = saleOf(state, p("auctionId"))?.lots.find((l) => String(l.itemIndex) === p("itemIndex"));
      return ok(lot ? { lot: lotView(lot), isPast: false } : null);
    }
    case "/admin/auctions/catalog/edit/saveAuctionLot": {
      const sale = saleOf(state, p("auctionId"));
      if (!sale) return fail("NOT_FOUND", "no such auction");
      if (!p("itemIndex")) return fail("VALIDATION", "itemIndex is required");
      const fields: Record<string, unknown> = {};
      for (const [k, v] of params) if (!["localId", "clientVersion", "auctionId", "id", "imageNames", "imagesListStr", "sellerId"].includes(k)) fields[k] = v;
      // like the real server: long texts are HTML, so a plain line break turns into a space and quotes are encoded
      for (const k of ["mainLangDesc", "mainLangConditionReport"]) if (typeof fields[k] === "string") fields[k] = (fields[k] as string).replace(/\s*\n\s*/g, " ").replace(/"/g, "&quot;").replace(/é/g, "&eacute;").replace(/í/g, "&iacute;");
      const id = p("id");
      // like the real server: two items of one sale never share a number
      if (sale.lots.some((l) => String(l.id) !== id && String(l.itemIndex) === p("itemIndex"))) return fail("VALIDATION", `A lot with index ${p("itemIndex")} already exists in this auction`);
      if (id) {
        const lot = sale.lots.find((l) => String(l.id) === id);
        if (!lot) return fail("NOT_FOUND", "no such lot");
        Object.assign(lot, fields);
        return ok(lotView(lot));
      }
      const lot: MockLot = { ...fields, id: ++state.seq, imageNames: [] };
      sale.lots.push(lot);
      return ok(lotView(lot));
    }
    case "/admin/auctions/catalog/order/setLotIndexAndAdjust": {
      const sale = saleOf(state, p("auctionId"));
      const lot = sale?.lots.find((l) => String(l.id) === p("lotId"));
      const to = Number(p("itemIndex"));
      if (!sale || !lot || !Number.isInteger(to)) return fail("NOT_FOUND", "no such lot");
      const from = Number(lot.itemIndex);
      // the lots between the old and the new place move one step towards the old place
      const changed: Record<string, string> = {};
      for (const l of sale.lots) {
        const n = Number(l.itemIndex);
        if (l === lot) continue;
        if (to < from && n >= to && n < from) l.itemIndex = String(n + 1);
        else if (to > from && n > from && n <= to) l.itemIndex = String(n - 1);
        else continue;
        changed[String(l.id)] = String(l.itemIndex);
      }
      lot.itemIndex = String(to);
      changed[String(lot.id)] = String(to);
      return ok(changed);
    }
    case "/admin/auctions/catalog/remove/removeLotFromAuction": {
      const sale = saleOf(state, p("auctionId"));
      const at = sale ? sale.lots.findIndex((l) => String(l.id) === p("lotId")) : -1;
      if (!sale || at < 0) return fail("NOT_FOUND", "no such lot");
      sale.lots.splice(at, 1);
      return ok(null);
    }
    case "/admin/users/data/searchUsersAsync": {
      const requestId = `req-${++state.seq}`;
      state.searches = { ...state.searches, [requestId]: { skip: Number(p("skip")), limit: Number(p("limit")) } };
      return ok(requestId);
    }
    case "/admin/users/data/getAsyncSearchUsersResult": {
      const search = state.searches?.[p("requestId") ?? ""];
      if (!search) return ok(null);
      const rows = (state.sellers ?? []).slice(search.skip, search.skip + search.limit).map((u) => {
        const row: string[] = new Array(57).fill("");
        Object.assign(row, { 0: String(u.id), 1: "APPROVED", 2: u.email, 3: u.firstName, 4: u.lastName, 9: u.phone, 40: "EXEMPTED_FROM_VAT" });
        return row;
      });
      return ok({ users: rows, count: state.sellers?.length ?? 0 });
    }
    case "/admin/users/update/saveDetails": {
      if (p("newUser") !== "true" || !p("firstName")) return fail("VALIDATION", "a new user needs a name");
      const user = { id: ++state.seq, firstName: p("firstName")!, lastName: p("lastName") ?? "", email: p("email") ?? "", phone: p("phone") ?? "" };
      state.sellers = [...(state.sellers ?? []), user];
      return ok(null);
    }
    case "/admin/users/sellers/contracts/items/bulkUpdateSeller": {
      if (!(state.sellers ?? []).some((u) => String(u.id) === p("sellerId"))) return fail("NOT_FOUND", "no such seller");
      for (const id of (p("lotIds") ?? "").split(",")) {
        const lot = lotOf(state, id);
        if (lot) lot.sellerId = Number(p("sellerId"));
      }
      return ok(null);
    }
    case "/admin/system/upload/uploadFileFromBinaryData": {
      const bytes = body instanceof Uint8Array ? body : new Uint8Array();
      if (!bytes.length) return fail("VALIDATION", "empty file");
      const file = `/tmp/mock/${++state.seq}-${url.searchParams.get("fileName") ?? "file"}`;
      state.uploads[file] = { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
      return ok({ uploadedFile: file });
    }
    case "/admin/catalog/images/addToLot": {
      const lot = lotOf(state, p("lotId"));
      if (!lot) return fail("NOT_FOUND", "no such lot");
      const added: string[] = [];
      for (const file of (p("filesPaths") ?? "").split(",")) {
        const upload = state.uploads[file];
        if (!upload) return fail("NOT_FOUND", "no such uploaded file");
        const name = `${++state.seq}.jpg`;
        state.pictures[`${lot.id}/${name}`] = upload.sha256;
        delete state.uploads[file];
        lot.imageNames.push(name);
        added.push(name);
      }
      return ok(added.join(","));
    }
    case "/admin/catalog/images/setImageInd": {
      const lot = lotOf(state, p("lotId"));
      const from = lot?.imageNames.indexOf(p("imageName") ?? "") ?? -1;
      if (!lot || from < 0) return fail("NOT_FOUND", "no such image");
      const [name] = lot.imageNames.splice(from, 1);
      lot.imageNames.splice(Number(p("ind")), 0, name!);
      return ok(null);
    }
    case "/admin/catalog/images/remove": {
      const lot = lotOf(state, p("lotId"));
      if (!lot || !lot.imageNames.includes(p("imageName") ?? "")) return fail("NOT_FOUND", "no such image");
      lot.imageNames = lot.imageNames.filter((n) => n !== p("imageName"));
      delete state.pictures[`${lot.id}/${p("imageName")}`];
      return ok(null);
    }
    case "/admin/catalog/categories/getCategories":
      // the real server's catalog type is an upper-case value
      return p("catalogType") === "AUCTION" ? ok(saleOf(state, p("catalogId"))?.categories ?? []) : fail("UNKNOWN", `No enum constant CatalogType.${p("catalogType")}`);
    case "/admin/catalog/categories/setLotsTags": {
      if (p("catalogType") !== "AUCTION") return fail("UNKNOWN", `No enum constant CatalogType.${p("catalogType")}`);
      for (const id of (p("lotIds") ?? "").split(",")) {
        const lot = lotOf(state, id);
        if (lot) lot.tags = p("tags") ?? "";
      }
      return ok(null);
    }
    default:
      return reply({ response: { errorType: "UNKNOWN", message: `unknown operation ${pathname}` } }, { status: 404 });
  }
}

export function mockTransport(store: MockStore): Transport {
  return async (url, init) => {
    const u = new URL(url);
    const state = store.read();
    const pathname = u.pathname;
    state.calls[pathname] = (state.calls[pathname] ?? 0) + 1;
    const fault = takeFault(state, pathname);
    if (fault === "network") {
      store.write(state);
      throw new TypeError("mock: connection reset");
    }
    if (fault === "http500") {
      store.write(state);
      return reply({ error: "boom" }, { status: 500 });
    }
    if (fault === "rate_limit") {
      store.write(state);
      return reply({ response: { success: false, errorCode: "RATE_LIMITED" } }, { status: 429, headers: { "retry-after": "1" } });
    }
    if (fault === "session_expired") state.sessions = [];
    if (fault === "mfa") state.mfaRequired = true;
    if (fault === "stale_client") {
      store.write(state);
      return fail("STALE_CLIENT", "client version is old");
    }
    if (fault === "reject") {
      store.write(state);
      return fail("VALIDATION", "הערך נדחה (תקלה מדומה)");
    }
    let body = init.body;
    if (fault === "corrupt" && typeof body === "string") {
      const params = new URLSearchParams(body);
      params.set("mainLangDesc", (params.get("mainLangDesc") ?? "").slice(0, 5));
      body = params.toString();
    }
    const res = handle(state, u, init.method, init.headers, body);
    store.write(state);
    if (fault === "lost_response") throw new TypeError("mock: response lost");
    if (fault === "not_json") return new Response("<html><body><h1>Error</h1><p>Request failed</p></body></html>", { status: 200, headers: { "content-type": "text/html" } });
    return res;
  };
}
