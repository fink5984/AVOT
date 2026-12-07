import { PlatformError, type Operation } from "./platform";

/*
 * HTTP and authentication, nothing else. Two APIs of the same house:
 *   internal  POST form fields to <base>/api<path>.api with the session cookie of an admin account (read from the
 *             admin interface's code: names are exact, most answer shapes are unverified);
 *   official  <base>/api/thirdparty/v1/server/<path>.api with a Bearer token (documented; must be enabled by support).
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
  login: { path: "/admin/system/sessions/create", write: false, op: "login" },
  check: { path: "/admin/system/sessions/check", write: false, op: "login" },
  totp: { path: "/admin/system/sessions/mfa/checkAdminTotpMfaCode", write: false, op: "login" },
  phoneCode: { path: "/admin/system/sessions/mfa/checkAdminPhoneMfaCode", write: false, op: "login" },
  getAll: { path: "/admin/auctions/get/getAll", write: false, op: "listSales" },
  getFull: { path: "/admin/auctions/get/getFull", write: false, op: "getSale" },
  catalog: { path: "/admin/auctions/catalog/getCatalogDataForAuction", write: false, op: "getCatalog" },
  lotInfo: { path: "/admin/auctions/catalog/edit/getLotInfoForEdit", write: false, op: "getLot" },
  saveLot: { path: "/admin/auctions/catalog/edit/saveAuctionLot", write: true, op: "updateLot" },
  upload: { path: "/admin/system/upload/uploadFileFromBinaryData", write: true, op: "uploadImage" },
  addToLot: { path: "/admin/catalog/images/addToLot", write: true, op: "attachImage" },
  setImageInd: { path: "/admin/catalog/images/setImageInd", write: true, op: "orderImages" },
  removeImage: { path: "/admin/catalog/images/remove", write: true, op: "removeImage" },
  categories: { path: "/admin/catalog/categories/getCategories", write: false, op: "listCategories" },
  setTags: { path: "/admin/catalog/categories/setLotsTags", write: true, op: "setTags" },
} as const satisfies Record<string, Endpoint>;

export const OFFICIAL = {
  whoami: { path: "meta/whoami", write: false, op: "login" },
  auctions: { path: "auctions/list", write: false, op: "listSales" },
  auction: { path: "auctions/get", write: false, op: "getSale" },
  saveAuction: { path: "auctions/saveAuction", write: true, op: "createSale" },
} as const satisfies Record<string, Endpoint>;

export interface SessionStore {
  get(): string | null;
  set(cookie: string | null): void | Promise<void>;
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
}

export const DEFAULT_CLIENT_VERSION = "3.5.3662";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function cookiesOf(res: Response): string | null {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
  const pairs = all.map((c) => c.split(";")[0]!.trim()).filter(Boolean);
  return pairs.length ? pairs.join("; ") : null;
}

export class BidspiritClient {
  private last = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: ClientOptions) {}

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
      try {
        body = await res.json();
      } catch {
        if (res.status === 401 || res.status === 403) throw new PlatformError("auth", `ביטספיריט דחה את הבקשה (${res.status})`, { operation: e.op });
        throw new PlatformError("contract", `תשובה לא צפויה מביטספיריט (${res.status}, לא JSON)`, { operation: e.op, outcomeUnknown: e.write });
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

  private form(e: Endpoint, params: Record<string, string>) {
    const body = new URLSearchParams({ ...params, localId: this.o.localId, clientVersion: this.o.clientVersion }).toString();
    const cookie = this.o.session.get();
    return this.send(e, this.url(e.path), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8", ...(cookie ? { cookie } : {}) }, body });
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
      throw new PlatformError("rejected", `ביטספיריט דחה את הפעולה: ${this.safeText(r.message ?? r.errorType)}`, { operation: e.op });
    }
    return r;
  }

  /** a message of the platform, with anything that is ours and secret removed */
  private safeText(v: unknown) {
    let s = String(v ?? "").slice(0, 300);
    for (const secret of [this.o.password, this.o.token, this.o.session.get()]) if (secret) s = s.split(secret).join("***");
    return s;
  }

  async login(): Promise<{ account: string | null }> {
    if (!this.o.user || !this.o.password) throw new PlatformError("auth", "לא הוגדרו פרטי התחברות לביטספיריט", { operation: "login" });
    await this.o.session.set(null);
    const e = INTERNAL.login;
    const { res, body } = await this.form(e, { user: this.o.user, password: this.o.password, systemPassword: "", remember: "false" });
    const r = this.unwrap(e, body);
    if (r === null) throw new PlatformError("auth", "ביטספיריט דחה את שם המשתמש או הסיסמה", { operation: "login" });
    const cookie = cookiesOf(res);
    if (!cookie) throw new PlatformError("contract", "ההתחברות הצליחה אך לא התקבלה עוגיית סשן", { operation: "login" });
    await this.o.session.set(cookie);
    const user = isRecord(r) && isRecord(r.user) ? r.user : null;
    return { account: user ? String(user.name ?? user.email ?? "") || null : null };
  }

  async submitMfaCode(code: string, via: "totp" | "phone") {
    const e = via === "totp" ? INTERNAL.totp : INTERNAL.phoneCode;
    const { body } = await this.form(e, { code });
    const r = this.unwrap(e, body);
    // an accepted code may well answer with nothing; the caller's next read shows whether the session is now complete
    if (r === false) throw new PlatformError("mfa", "קוד האימות לא התקבל", { operation: "login" });
  }

  /**
   * A call of the internal API. A session that ended is renewed once and the request repeated: the platform refused it
   * before doing anything, so repeating cannot duplicate.
   */
  async internal(e: Endpoint, params: Record<string, string> = {}): Promise<unknown> {
    this.guard(e);
    if (!this.o.session.get()) await this.login();
    try {
      return this.unwrap(e, (await this.form(e, params)).body);
    } catch (err) {
      if (!(err instanceof PlatformError) || err.kind !== "auth" || !this.hasCredentials) throw err;
      await this.login();
      return this.unwrap(e, (await this.form(e, params)).body);
    }
  }

  /** The one request that is not a form: the file's bytes are the body. */
  async uploadBinary(fileName: string, bytes: Buffer): Promise<unknown> {
    const e = INTERNAL.upload;
    this.guard(e);
    if (!this.o.session.get()) await this.login();
    const call = async () => {
      const cookie = this.o.session.get();
      const { body } = await this.send(e, this.url(e.path, { fileName, localId: this.o.localId, clientVersion: this.o.clientVersion }), {
        method: "POST",
        headers: { "content-type": "application/octet-stream", ...(cookie ? { cookie } : {}) },
        body: new Uint8Array(bytes),
      });
      // the reference shows both { response: { uploadedFile } } and, for the sibling upload, a bare { uploadedFile }
      return isRecord(body) && !("response" in body) && "uploadedFile" in body ? body : this.unwrap(e, body);
    };
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof PlatformError) || err.kind !== "auth" || !this.hasCredentials) throw err;
      await this.login();
      return call();
    }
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
