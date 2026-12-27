import { PlatformError, type Operation } from "./platform";

/*
 * HTTP and authentication, nothing else. Two APIs of the same house:
 *   internal  POST form fields to <base>/api<path>.api with the session cookie of an admin account (read from the
 *             admin interface's code: names are exact, most answer shapes are unverified);
 *   official  <base>/api/thirdparty/v1/server/<path>.api with a Bearer token (documented; must be enabled by support).
 *
 * Signing in follows the admin console itself (checked against the real server): open the console page for a session
 * cookie, read the public settings for the device id and current client version, then sign in. An account with two-step
 * verification then answers "mfaSessionExpired", and every admin call says SESSION_ENDED until the code is entered.
 *
 * Only the paths listed here can be requested. Writes are refused unless the caller was built with writes allowed.
 * Passwords, tokens, cookies and request bodies are never logged and never part of an error message.
 */

export type Transport = (url: string, init: { method: string; headers: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal }) => Promise<Response>;

interface Endpoint {
  path: string;
  write: boolean;
  op: Operation;
}

export const INTERNAL = {
  settings: { path: "/system/settings/getPublicSettings", write: false, op: "login" },
  login: { path: "/admin/system/sessions/create", write: false, op: "login" },
  sendCode: { path: "/admin/system/sessions/mfa/sendMfaCodeToAdmin", write: false, op: "login" },
  check: { path: "/admin/system/sessions/check", write: false, op: "login" },
  totp: { path: "/admin/system/sessions/mfa/checkAdminTotpMfaCode", write: false, op: "login" },
  phoneCode: { path: "/admin/system/sessions/mfa/checkAdminPhoneMfaCode", write: false, op: "login" },
  getAll: { path: "/admin/auctions/get/getAll", write: false, op: "listSales" },
  getFull: { path: "/admin/auctions/get/getFull", write: false, op: "getSale" },
  // the three requests the console makes to open a sale, in this order
  createAuction: { path: "/admin/auctions/create", write: true, op: "createSale" },
  updateAuction: { path: "/admin/auctions/update/updateDetails", write: true, op: "createSale" },
  saveAuctionDay: { path: "/admin/auctions/days/save", write: true, op: "createSale" },
  catalog: { path: "/admin/auctions/catalog/getCatalogDataForAuction", write: false, op: "getCatalog" },
  // not catalog/edit/getLotInfoForEdit: on the real server that answers with the lot's bids and bidders, not the lot
  lotByIndex: { path: "/admin/auctions/catalog/search/getItemInfoByIndex", write: false, op: "getLot" },
  saveLot: { path: "/admin/auctions/catalog/edit/saveAuctionLot", write: true, op: "updateLot" },
  // the console deletes an item with a GET, the ids in the address
  moveLot: { path: "/admin/auctions/catalog/order/setLotIndexAndAdjust", write: true, op: "moveLot" },
  removeLot: { path: "/admin/auctions/catalog/remove/removeLotFromAuction", write: true, op: "deleteLot" },
  upload: { path: "/admin/system/upload/uploadFileFromBinaryData", write: true, op: "uploadImage" },
  addToLot: { path: "/admin/catalog/images/addToLot", write: true, op: "attachImage" },
  setImageInd: { path: "/admin/catalog/images/setImageInd", write: true, op: "orderImages" },
  removeImage: { path: "/admin/catalog/images/remove", write: true, op: "removeImage" },
  categories: { path: "/admin/catalog/categories/getCategories", write: false, op: "listCategories" },
  setTags: { path: "/admin/catalog/categories/setLotsTags", write: true, op: "setTags" },
  // the console's sellers list: a search is started, then its result is fetched
  searchUsers: { path: "/admin/users/data/searchUsersAsync", write: false, op: "listSellers" },
  searchResult: { path: "/admin/users/data/getAsyncSearchUsersResult", write: false, op: "listSellers" },
  // one user in full (read): addresses, tax details, notes, flags
  userFull: { path: "/admin/users/data/getFullUserInfo", write: false, op: "listSellers" },
  // the bills of one user for one sale (read): the open bill with its state (DRAFT until it is issued)
  userBills: { path: "/admin/auctions/payments/users/bills/getUserBillsForAuction", write: false, op: "listSellers" },
  saveUser: { path: "/admin/users/update/saveDetails", write: true, op: "createSeller" },
  setSeller: { path: "/admin/users/sellers/contracts/items/bulkUpdateSeller", write: true, op: "setSeller" },
} as const satisfies Record<string, Endpoint>;

export const OFFICIAL = {
  whoami: { path: "meta/whoami", write: false, op: "login" },
  auctions: { path: "auctions/list", write: false, op: "listSales" },
  auction: { path: "auctions/get", write: false, op: "getSale" },
  saveAuction: { path: "auctions/saveAuction", write: true, op: "createSale" },
} as const satisfies Record<string, Endpoint>;

/** the sign-in as a browser would keep it */
export interface SessionState {
  cookies: Record<string, string>;
  localId: string;
  clientVersion: string;
}

export interface SessionStore {
  get(): SessionState | null;
  set(state: SessionState | null): void | Promise<void>;
}

export interface ClientOptions {
  baseUrl: string;
  transport: Transport;
  writes: boolean;
  user?: string | null;
  password?: string | null;
  token?: string | null;
  clientVersion: string;
  localId: string;
  session: SessionStore;
  /** minimum gap between two requests */
  minIntervalMs?: number;
  timeoutMs?: number;
  /** false = never sign in by itself: a call without a live session fails with "auth" (background looks that must not knock) */
  autoLogin?: boolean;
}

export const DEFAULT_CLIENT_VERSION = "3.5.3662";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const CONSOLE_PATH = "/html/adminConsole/";
const SESSION_COOKIE = "JSESSIONID";

/** the answer's cookies on top of the ones we hold; null = nothing changed */
function mergeCookies(current: Record<string, string>, res: Response): Record<string, string> | null {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
  let changed = false;
  const next = { ...current };
  for (const line of all) {
    const pair = line.split(";")[0]!;
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const gone = !value || /max-age=0(;|$)/i.test(line);
    if (gone ? !(name in next) : next[name] === value) continue;
    changed = true;
    if (gone) delete next[name];
    else next[name] = value;
  }
  return changed ? next : null;
}

export class BidspiritClient {
  private last = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: ClientOptions) {}

  /** the first label of the house's address ("otzarot") */
  get houseCode() {
    return new URL(this.o.baseUrl).hostname.split(".")[0]!;
  }

  get hasToken() {
    return !!this.o.token;
  }
  get hasCredentials() {
    return !!(this.o.user && this.o.password);
  }

  /** one request at a time with a minimum gap: the platform is never flooded */
  private slot<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const wait = this.last + (this.o.minIntervalMs ?? 0) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.last = Date.now();
      return fn();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private guard(e: Endpoint) {
    if (e.write && !this.o.writes) throw new PlatformError("writes_disabled", "כתיבה לביטספיריט כבויה. אפשר לקרוא בלבד.", { operation: e.op });
  }

  private async send(e: Endpoint, url: string, init: Parameters<Transport>[1]): Promise<{ res: Response; body: unknown }> {
    return this.slot(async () => {
      let res: Response;
      try {
        res = await this.o.transport(url, { ...init, signal: AbortSignal.timeout(this.o.timeoutMs ?? 60_000) });
      } catch (err) {
        const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new PlatformError("temporary", timeout ? "ביטספיריט לא ענה בזמן" : "אין תקשורת עם ביטספיריט", { operation: e.op, outcomeUnknown: e.write });
      }
      if (res.status === 429) {
        const after = Number(res.headers.get("retry-after"));
        throw new PlatformError("rate_limit", "ביטספיריט מגביל את קצב הבקשות", { operation: e.op, retryAfterMs: Number.isFinite(after) && after > 0 ? after * 1000 : 60_000 });
      }
      if (res.status >= 500) throw new PlatformError("temporary", `תקלה בשרת ביטספיריט (${res.status})`, { operation: e.op, outcomeUnknown: e.write });
      let body: unknown;
      let raw = "";
      try {
        raw = await res.text();
        body = JSON.parse(raw);
      } catch {
        if (res.status === 401 || res.status === 403) throw new PlatformError("auth", `ביטספיריט דחה את הבקשה (${res.status})`, { operation: e.op });
        // what the answer really was (kind, size, its first words): the next person to look sees it at once
        throw new PlatformError("contract", `תשובה לא צפויה מביטספיריט (${res.status}, לא JSON: ${this.describeAnswer(res, raw)})`, { operation: e.op, outcomeUnknown: e.write });
      }
      return { res, body };
    });
  }

  /* ───────────── internal API ───────────── */

  private url(path: string, query?: Record<string, string>) {
    const u = new URL(`${this.o.baseUrl.replace(/\/$/, "")}/api${path}.api`);
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
    return u.toString();
  }

  private state(): SessionState {
    return this.o.session.get() ?? { cookies: {}, localId: this.o.localId, clientVersion: this.o.clientVersion };
  }

  private hasSession() {
    return !!this.o.session.get() && Object.keys(this.state().cookies).length > 0;
  }

  /** the headers the admin console itself sends (the client names itself honestly) */
  private headers(extra: Record<string, string> = {}) {
    const base = this.o.baseUrl.replace(/\/$/, "");
    const cookie = Object.entries(this.state().cookies).map(([k, v]) => `${k}=${v}`).join("; ");
    return { "x-requested-with": "XMLHttpRequest", origin: base, referer: `${base}${CONSOLE_PATH}`, "user-agent": "AVOT-Studio", ...(cookie ? { cookie } : {}), ...extra };
  }

  private async keep(res: Response) {
    const state = this.state();
    const cookies = mergeCookies(state.cookies, res);
    if (cookies) await this.o.session.set({ ...state, cookies });
  }

  private async form(e: Endpoint, params: Record<string, string>) {
    const { localId, clientVersion } = this.state();
    const body = new URLSearchParams({ ...params, localId, clientVersion }).toString();
    const sent = await this.send(e, this.url(e.path), { method: "POST", headers: this.headers({ "content-type": "application/x-www-form-urlencoded; charset=utf-8" }), body });
    await this.keep(sent.res);
    return sent;
  }

  /** the console page: only its session cookie matters */
  private async openConsole() {
    const res = await this.slot(async () => {
      try {
        return await this.o.transport(`${this.o.baseUrl.replace(/\/$/, "")}${CONSOLE_PATH}`, { method: "GET", headers: this.headers(), signal: AbortSignal.timeout(this.o.timeoutMs ?? 60_000) });
      } catch {
        throw new PlatformError("temporary", "אין תקשורת עם ביטספיריט", { operation: "login" });
      }
    });
    if (res.status >= 500) throw new PlatformError("temporary", `תקלה בשרת ביטספיריט (${res.status})`, { operation: "login" });
    await this.keep(res);
  }

  /** the device id the server gives the console, and the client version it expects now */
  private async readSettings() {
    const e = INTERNAL.settings;
    const sent = await this.send(e, this.url(e.path, { sessionType: "ADMIN" }), { method: "GET", headers: this.headers() });
    await this.keep(sent.res);
    const r = this.unwrap(e, sent.body);
    if (!isRecord(r)) return;
    const state = this.state();
    await this.o.session.set({
      ...state,
      localId: typeof r.localId === "string" && r.localId ? r.localId : state.localId,
      clientVersion: typeof r.version === "string" && /^[0-9.]{1,20}$/.test(r.version) ? r.version : state.clientVersion,
    });
  }

  /** Unwraps { response } and turns the platform's errorType into ours. */
  private unwrap(e: Endpoint, body: unknown): unknown {
    // the real server omits an empty result altogether: "nothing to return" arrives as {} (seen on sessions/check)
    if (isRecord(body) && Object.keys(body).length === 0) return null;
    if (!isRecord(body) || !("response" in body)) throw new PlatformError("contract", "תשובה לא צפויה מביטספיריט (חסר השדה response)", { operation: e.op, outcomeUnknown: e.write });
    const r = body.response;
    if (isRecord(r) && typeof r.errorType === "string") {
      if (r.errorType === "SESSION_ENDED") throw new PlatformError("auth", "ההתחברות לביטספיריט פגה", { operation: e.op });
      if (r.errorType === "MFA_EXPIRED") throw new PlatformError("mfa", "נדרש קוד אימות דו-שלבי של ביטספיריט", { operation: e.op });
      if (r.errorType === "STALE_CLIENT") throw new PlatformError("stale_client", "גרסת הממשק של ביטספיריט התעדכנה. יש לעדכן את מספר הגרסה בהגדרות החיבור.", { operation: e.op });
      const said = this.safeText(r.message ?? r.errorType);
      // seen on a lot the platform created half-way: its catalog type is missing, so nothing can be attached to it
      if (/getCatalogType\(\)/.test(said) && /null/.test(said)) throw new PlatformError("rejected", `הפריט בביטספיריט נוצר חלקית (חסר בו סוג הקטלוג), ולכן אי אפשר לצרף לו תמונות. יש למחוק אותו בביטספיריט ואז לנסות שוב. תשובת ביטספיריט: ${said}`, { operation: e.op });
      throw new PlatformError("rejected", `ביטספיריט דחה את הפעולה: ${said}`, { operation: e.op });
    }
    return r;
  }

  /** "text/html, 812 תווים, <ההתחלה>" of an answer that is not JSON, safe to show and to store */
  private describeAnswer(res: Response, raw: string) {
    const kind = (res.headers.get("content-type") ?? "ללא סוג").split(";")[0]!.trim();
    const start = this.safeText(raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()).slice(0, 160);
    return `${kind}, ${raw.length} תווים${start ? `, "${start}"` : ", ריקה"}`;
  }

  /** a message of the platform, with anything that is ours and secret removed */
  private safeText(v: unknown) {
    let s = String(v ?? "").slice(0, 300);
    for (const secret of [this.o.password, this.o.token, ...Object.values(this.o.session.get()?.cookies ?? {})]) if (secret) s = s.split(secret).join("***");
    return s;
  }

  /** the signed-in person's name, from the last sign-in */
  account: string | null = null;

  /** A fresh sign-in. Throws "mfa" (with the pending session kept) when a verification code is still needed. */
  async login(): Promise<{ account: string | null }> {
    if (!this.o.user || !this.o.password) throw new PlatformError("auth", "לא הוגדרו פרטי התחברות לביטספיריט", { operation: "login" });
    // what identifies this device stays, as in a browser; the old session does not
    const { [SESSION_COOKIE]: _old, ...device } = this.state().cookies;
    await this.o.session.set({ ...this.state(), cookies: device });
    await this.openConsole();
    await this.readSettings();
    const e = INTERNAL.login;
    const { body } = await this.form(e, { user: this.o.user, password: this.o.password, systemPassword: "", remember: "true" });
    const r = this.unwrap(e, body);
    if (r === null) throw new PlatformError("auth", "ביטספיריט דחה את שם המשתמש או הסיסמה", { operation: "login" });
    if (!Object.keys(this.state().cookies).length) throw new PlatformError("contract", "ההתחברות הצליחה אך לא התקבלה עוגיית סשן", { operation: "login" });
    const user = isRecord(r) && isRecord(r.user) ? r.user : null;
    this.account = user ? String(user.fullName ?? user.name ?? user.email ?? "") || null : null;
    if (isRecord(r) && r.mfaSessionExpired === true) {
      throw new PlatformError("mfa", user?.mfaDevice === "PHONE" ? "הסיסמה התקבלה. נדרש קוד אימות שנשלח לטלפון: לחצו \"שליחת קוד לטלפון\" והזינו אותו." : "הסיסמה התקבלה. נדרש קוד אימות דו-שלבי.", { operation: "login" });
    }
    return { account: this.account };
  }

  /** Asks Bidspirit to text the account holder a code. Only a person's click calls this. */
  async sendMfaCode() {
    const e = INTERNAL.sendCode;
    const { body } = await this.form(e, { via: "sms", lang: "he" });
    if (this.unwrap(e, body) === false) throw new PlatformError("rejected", "ביטספיריט לא שלח קוד", { operation: "login" });
  }

  async submitMfaCode(code: string, via: "totp" | "phone") {
    const e = via === "totp" ? INTERNAL.totp : INTERNAL.phoneCode;
    const { body } = await this.form(e, { code });
    const r = this.unwrap(e, body);
    // an accepted code may well answer with nothing; the caller's next read shows whether the session is now complete
    if (r === false) throw new PlatformError("mfa", "קוד האימות לא התקבל", { operation: "login" });
  }

  /**
   * Repeats a request that the platform refused BEFORE doing anything (ended session, newer client version), so it
   * cannot duplicate.
   */
  private async renewing<T>(call: () => Promise<T>): Promise<T> {
    if (!this.hasSession()) {
      if (this.o.autoLogin === false) throw new PlatformError("auth", "אין התחברות פעילה לביטספיריט, והקריאה האוטומטית לא מתחברת בעצמה", { operation: "login" });
      await this.login();
    }
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof PlatformError) || !this.hasCredentials || this.o.autoLogin === false) throw err;
      if (err.kind === "auth") await this.login();
      else if (err.kind === "stale_client") await this.readSettings();
      else throw err;
      return call();
    }
  }

  /** A call of the internal API. */
  async internal(e: Endpoint, params: Record<string, string> = {}): Promise<unknown> {
    this.guard(e);
    return this.renewing(async () => this.unwrap(e, (await this.form(e, params)).body));
  }

  /** A request the console makes with GET, the parameters in the address. */
  async internalGet(e: Endpoint, params: Record<string, string> = {}): Promise<unknown> {
    this.guard(e);
    return this.renewing(async () => {
      const { localId, clientVersion } = this.state();
      const sent = await this.send(e, this.url(e.path, { ...params, localId, clientVersion, _: String(Date.now()) }), { method: "GET", headers: this.headers() });
      await this.keep(sent.res);
      return this.unwrap(e, sent.body);
    });
  }

  /** The one request that is not a form: the file's bytes are the body. */
  async uploadBinary(fileName: string, bytes: Buffer): Promise<unknown> {
    const e = INTERNAL.upload;
    this.guard(e);
    return this.renewing(async () => {
      const sent = await this.send(e, this.url(e.path, { fileName, localId: this.state().localId }), {
        method: "POST",
        headers: this.headers({ "content-type": "application/octet-stream" }),
        body: new Uint8Array(bytes),
      });
      await this.keep(sent.res);
      const body = sent.body;
      // the reference shows both { response: { uploadedFile } } and, for the sibling upload, a bare { uploadedFile }
      return isRecord(body) && !("response" in body) && "uploadedFile" in body ? body : this.unwrap(e, body);
    });
  }

  /* ───────────── official Server API ───────────── */

  async official(e: Endpoint, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    this.guard(e);
    if (!this.o.token) throw new PlatformError("auth", "לא הוגדר טוקן ל-API הרשמי", { operation: e.op });
    const post = e.write;
    const url = new URL(`${this.o.baseUrl.replace(/\/$/, "")}/api/thirdparty/v1/server/${e.path}.api`);
    if (!post) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const { res, body } = await this.send(e, url.toString(), {
      method: post ? "POST" : "GET",
      headers: { authorization: `Bearer ${this.o.token}`, ...(post ? { "content-type": "application/json" } : {}) },
      ...(post ? { body: JSON.stringify(params) } : {}),
    });
    const r = isRecord(body) && isRecord(body.response) ? body.response : null;
    if (!r) throw new PlatformError("contract", "תשובה לא צפויה מה-API הרשמי", { operation: e.op, outcomeUnknown: e.write });
    if (r.success !== true) {
      const code = String(r.errorCode ?? res.status);
      const message = `ה-API הרשמי דחה את הבקשה (${code}): ${this.safeText(r.errorMessage)}`;
      throw new PlatformError(res.status === 401 || res.status === 403 ? "auth" : "rejected", message, { operation: e.op });
    }
    return r;
  }
}
