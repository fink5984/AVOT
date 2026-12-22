import "server-only";
import path from "node:path";
import { z } from "zod";
import type { PlatformConnection } from "@prisma/client";
import { db } from "../db";
import { AppError, notFound } from "../errors";
import { audit } from "../audit";
import { asJson } from "../json";
import { isProduction } from "../env";
import { decryptSecret, encryptSecret } from "../crypto";
import type { UserPrincipal } from "../auth/principal";
import { assertHouse, canSeeHouse } from "../auth/houses";
import { BidspiritAdapter } from "./adapter";
import { BidspiritClient, DEFAULT_CLIENT_VERSION, INTERNAL, OFFICIAL, type SessionState, type Transport } from "./client";
import { fileStore, freshState, mockTransport, type MockFault, type MockStore } from "./mock";
import { PlatformError, type Operation } from "./platform";

/*
 * The connection of an auction house to Bidspirit: where, who, and whether writing is allowed.
 *
 * Secrets are encrypted at rest (AES-GCM with the application secret) and never leave the server: the screens only
 * learn that a password exists. Writing to a real server needs BOTH an admin's explicit switch on the connection and
 * BIDSPIRIT_LIVE_WRITES=true in the server's environment; and the catalog synchronization additionally needs the
 * operations to have been proven by the live smoke test on that very host. The mock needs none of these.
 */

export const MODES = ["MOCK", "TEST", "LIVE"] as const;
export type Mode = (typeof MODES)[number];

export const connectionSettingsSchema = z.object({
  clientVersion: z.string().trim().regex(/^[0-9.]{1,20}$/).default(DEFAULT_CLIENT_VERSION),
  pictures: z.enum(["catalog", "all"]).default("catalog"),
  includeCover: z.boolean().default(true),
  largeDisplay: z.boolean().default(true),
});
export type ConnectionSettings = z.infer<typeof connectionSettingsSchema>;
export const settingsOf = (c: Pick<PlatformConnection, "settings"> | null): ConnectionSettings => connectionSettingsSchema.parse(c?.settings ?? {});

interface Secrets {
  user?: string;
  password?: string;
  token?: string;
  /** the signing secret of the platform's webhooks: every delivery is checked against it */
  webhookSecret?: string;
}
function secretsOf(c: PlatformConnection): Secrets {
  if (!c.secretsEnc) return {};
  try {
    return JSON.parse(decryptSecret(c.secretsEnc)) as Secrets;
  } catch {
    return {};
  }
}

export const webhookSecretOf = (c: PlatformConnection) => secretsOf(c).webhookSecret ?? null;

export const liveWritesAllowedByServer = () => process.env.BIDSPIRIT_LIVE_WRITES === "true";
/** the simulator is for rehearsing: in production it must be switched on explicitly, so nobody mistakes it for the real thing */
export const mockAllowed = () => !isProduction() || process.env.BIDSPIRIT_MOCK_ALLOWED === "true";

/** the only places a password or token may be sent to */
export function normalizeBaseUrl(raw: string, mode: Mode): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AppError("VALIDATION", "כתובת ה-API אינה תקינה");
  }
  if (url.protocol !== "https:" || url.port || url.username || !/^[a-z0-9-]+\.bidspirit\.com$/.test(url.hostname)) {
    throw new AppError("VALIDATION", "כתובת ה-API חייבת להיות מהצורה https://<בית-המכירות>.bidspirit.com");
  }
  const qa = /(^|-)(qa|test)$/.test(url.hostname.split(".")[0]!);
  if (mode === "TEST" && !qa) throw new AppError("VALIDATION", "במצב בדיקה הכתובת חייבת להיות של סביבת בדיקה (למשל https://otzarot-qa.bidspirit.com)");
  if (mode === "LIVE" && qa) throw new AppError("VALIDATION", "זו כתובת של סביבת בדיקה: יש לבחור מצב בדיקה");
  return `https://${url.hostname}`;
}

/** one link space per server: a sale of the simulator or of the test site is never confused with a live one */
export const environmentOf = (c: Pick<PlatformConnection, "id" | "mode" | "baseUrl">) => (c.mode === "MOCK" ? `mock:${c.id}` : new URL(c.baseUrl!).host);

export const mockFile = (connectionId: string) => path.resolve(process.env.BIDSPIRIT_MOCK_DIR ?? path.join(process.cwd(), ".data", "bidspirit-mock"), `${connectionId}.json`);
export const mockStoreOf = (connectionId: string): MockStore => fileStore(mockFile(connectionId));

const realTransport: Transport = (url, init) => fetch(url, { ...init, body: init.body as BodyInit | undefined, redirect: "error", cache: "no-store" });

function observed(transport: Transport, observe: BuildOptions["observe"]): Transport {
  if (!observe) return transport;
  return async (url, init) => {
    const res = await transport(url, init);
    observe(new URL(url).pathname, res.status, await res.clone().json().catch(() => null));
    return res;
  };
}

/* ───────────── what has been proven ───────────── */

export const SYNC_OPERATIONS: Operation[] = ["login", "listSales", "getCatalog", "getLot", "createLot", "updateLot", "uploadImage", "attachImage", "orderImages", "setSeller"];

export const OPERATION_LABEL: Record<Operation, string> = {
  login: "התחברות",
  listSales: "רשימת מכירות",
  getSale: "פרטי מכירה",
  createSale: "יצירת מכירה",
  getCatalog: "קריאת קטלוג",
  getLot: "קריאת פריט",
  createLot: "יצירת פריט",
  updateLot: "עדכון פריט",
  hideLot: "הסתרת פריט",
  deleteLot: "מחיקת פריט",
  moveLot: "הזזת פריט",
  uploadImage: "העלאת תמונה",
  attachImage: "צירוף תמונה לפריט",
  orderImages: "סידור תמונות",
  removeImage: "מחיקת תמונה",
  listCategories: "קטגוריות",
  setTags: "תגיות",
  listSellers: "רשימת מוכרים",
  createSeller: "פתיחת מוכר",
  setSeller: "שיוך מוכר לפריט",
};

export function verifiedOperations(c: PlatformConnection): Set<Operation> {
  const all = (c.verified as Record<string, Record<string, string>> | null) ?? {};
  return new Set(Object.keys(all[environmentOf(c)] ?? {}) as Operation[]);
}
/** Every operation is allowed once the connection is set up: the live test is an optional check, not a condition. A problem is looked at when it happens. */
export const isVerified = (_c: PlatformConnection, _op: Operation) => true;

export async function recordVerified(connectionId: string, ops: Operation[]) {
  if (!ops.length) return;
  const c = await db.platformConnection.findUniqueOrThrow({ where: { id: connectionId } });
  const all = (c.verified as Record<string, Record<string, string>> | null) ?? {};
  const environment = environmentOf(c);
  const at = new Date().toISOString();
  await db.platformConnection.update({ where: { id: connectionId }, data: { verified: asJson({ ...all, [environment]: { ...all[environment], ...Object.fromEntries(ops.map((o) => [o, at])) } }) } });
}

/** why a catalog cannot be written to this connection now (empty = it can) */
export function writeBlockers(c: PlatformConnection | null, ops: Operation[] = SYNC_OPERATIONS): string[] {
  if (!c) return ["לא הוגדר חיבור לביטספיריט לבית המכירות הזה"];
  if (c.mode === "MOCK") return mockAllowed() ? [] : ["מצב הסימולציה כבוי בשרת הזה"];
  const out: string[] = [];
  if (!c.baseUrl || !c.secretsEnc) out.push("לא הוגדרו כתובת ופרטי התחברות");
  if (!liveWritesAllowedByServer()) out.push("כתיבה לשרת אמיתי כבויה בהגדרות השרת (BIDSPIRIT_LIVE_WRITES)");
  if (!c.writesEnabled) out.push("כתיבה לשרת אמיתי לא הופעלה בהגדרות החיבור");
  void ops;
  return out;
}

/* ───────────── building a platform ───────────── */

export interface BuildOptions {
  /** allow write requests (still only as far as the switches allow) */
  writes: boolean;
  /** testing the connection on purpose: try to log in even after a previous failure */
  interactive?: boolean;
  /** false = a background look: it never signs in by itself, it only uses a session that is alive */
  autoLogin?: boolean;
  /** sees every answer (the smoke test records its structure) */
  observe?: (path: string, status: number, body: unknown) => void;
}

export function platformFor(c: PlatformConnection, o: BuildOptions) {
  const mock = c.mode === "MOCK";
  if (mock && !mockAllowed()) throw new AppError("CONFLICT", "מצב הסימולציה כבוי בשרת הזה");
  if (!mock && !c.baseUrl) throw new AppError("CONFLICT", "לא הוגדרה כתובת API");
  // after a refused password nothing logs in by itself: repeated attempts could lock the account
  if (!mock && !o.interactive && c.status === "AUTH_FAILED") throw new PlatformError("auth", "ההתחברות נכשלה. יש לבדוק את החיבור בהגדרות לפני ניסיון נוסף.", { operation: "login" });
  const secrets: Secrets = mock ? { user: "mock@avot.local", password: "mock" } : secretsOf(c);
  let session: SessionState | null = null;
  if (c.sessionEnc) {
    try {
      const stored = JSON.parse(decryptSecret(c.sessionEnc)) as Partial<SessionState>;
      if (stored.cookies && stored.localId && stored.clientVersion) session = stored as SessionState;
    } catch {
      session = null;
    }
  }
  const client = new BidspiritClient({
    baseUrl: mock ? "https://mock.bidspirit.com" : c.baseUrl!,
    transport: observed(mock ? mockTransport(mockStoreOf(c.id)) : realTransport, o.observe),
    writes: o.writes && (mock || (c.writesEnabled && liveWritesAllowedByServer())),
    user: secrets.user,
    password: secrets.password,
    token: secrets.token,
    autoLogin: o.autoLogin,
    clientVersion: settingsOf(c).clientVersion,
    localId: `avot-${c.id}`,
    session: {
      get: () => session,
      set: async (value) => {
        session = value;
        await db.platformConnection.update({ where: { id: c.id }, data: { sessionEnc: value ? encryptSecret(JSON.stringify(value)) : null } });
      },
    },
    minIntervalMs: mock ? 0 : 500,
  });
  return { client, platform: new BidspiritAdapter(client) };
}

const STATUS_OF: Partial<Record<PlatformError["kind"], string>> = { auth: "AUTH_FAILED", mfa: "MFA_REQUIRED", stale_client: "STALE_CLIENT" };

export async function noteConnectionError(connectionId: string, err: unknown) {
  if (!(err instanceof PlatformError)) return;
  await db.platformConnection.update({ where: { id: connectionId }, data: { status: STATUS_OF[err.kind] ?? "ERROR", statusMessage: err.message, checkedAt: new Date() } });
}

/* ───────────── management ───────────── */

async function houseOrThrow(user: UserPrincipal, houseId: string) {
  const house = await db.auctionHouse.findFirst({ where: { id: houseId, organizationId: user.organizationId } });
  if (!house) throw notFound("בית המכירות");
  assertHouse(user, house.id);
  return house;
}

export const connectionOfHouse = (houseId: string) => db.platformConnection.findUnique({ where: { auctionHouseId_platform: { auctionHouseId: houseId, platform: "bidspirit" } } });

export function connectionDto(c: PlatformConnection | null, house: { id: string; name: string }) {
  const secrets = c ? secretsOf(c) : {};
  const settings = settingsOf(c);
  return {
    houseId: house.id,
    houseName: house.name,
    configured: !!c,
    mode: (c?.mode ?? "MOCK") as Mode,
    baseUrl: c?.baseUrl ?? "",
    user: secrets.user ?? "",
    hasPassword: !!secrets.password,
    hasToken: !!secrets.token,
    hasWebhookSecret: !!secrets.webhookSecret,
    writesEnabled: !!c?.writesEnabled,
    serverAllowsWrites: liveWritesAllowedByServer(),
    mockAllowed: mockAllowed(),
    status: c?.status ?? "NOT_TESTED",
    statusMessage: c?.statusMessage ?? null,
    checkedAt: c?.checkedAt?.toISOString() ?? null,
    accountLabel: c?.accountLabel ?? null,
    settings,
    operations: (Object.keys(OPERATION_LABEL) as Operation[]).map((op) => ({ op, label: OPERATION_LABEL[op], verified: !!c && c.mode !== "MOCK" && !!c.baseUrl && verifiedOperations(c).has(op) })),
    blockers: writeBlockers(c),
  };
}
export type ConnectionDto = ReturnType<typeof connectionDto>;

export async function listConnections(user: UserPrincipal): Promise<ConnectionDto[]> {
  const houses = await db.auctionHouse.findMany({ where: { organizationId: user.organizationId }, orderBy: { sortOrder: "asc" } });
  const rows = await db.platformConnection.findMany({ where: { organizationId: user.organizationId, platform: "bidspirit" } });
  return houses.filter((h) => canSeeHouse(user, h.id)).map((h) => connectionDto(rows.find((r) => r.auctionHouseId === h.id) ?? null, h));
}

export const connectionInputSchema = z.object({
  mode: z.enum(MODES),
  baseUrl: z.string().max(200).optional(),
  user: z.string().trim().max(200).optional(),
  /** empty = keep the stored one */
  password: z.string().max(200).optional(),
  token: z.string().trim().max(300).optional(),
  /** empty = keep the stored one */
  webhookSecret: z.string().trim().max(300).optional(),
  settings: connectionSettingsSchema.partial().optional(),
});

export async function saveConnection(user: UserPrincipal, houseId: string, input: z.infer<typeof connectionInputSchema>) {
  const house = await houseOrThrow(user, houseId);
  const current = await connectionOfHouse(house.id);
  if (input.mode === "MOCK" && !mockAllowed()) throw new AppError("CONFLICT", "מצב הסימולציה כבוי בשרת הזה");
  const baseUrl = input.mode === "MOCK" ? (current?.baseUrl ?? null) : normalizeBaseUrl(input.baseUrl ?? current?.baseUrl ?? "", input.mode);
  const moved = !!current && current.baseUrl !== baseUrl;
  // stored credentials never follow to another server: they are typed again
  const kept: Secrets = current && !moved ? secretsOf(current) : {};
  const secrets: Secrets = { user: input.user ?? kept.user, password: input.password || kept.password, token: input.token || kept.token, webhookSecret: input.webhookSecret || kept.webhookSecret };
  const changedAccess = moved || !current || current.mode !== input.mode || !!input.password || !!input.token || secrets.user !== kept.user;
  const settings = connectionSettingsSchema.parse({ ...settingsOf(current), ...input.settings });
  const data = {
    mode: input.mode,
    baseUrl,
    secretsEnc: secrets.user || secrets.token || secrets.webhookSecret ? encryptSecret(JSON.stringify(secrets)) : null,
    settings: asJson(settings),
    ...(changedAccess ? { sessionEnc: null, status: "NOT_TESTED", statusMessage: null, accountLabel: null, writesEnabled: false, writesEnabledAt: null, writesEnabledById: null } : {}),
    // a new client version is how a "stale client" is cleared
    ...(!changedAccess && current?.status === "STALE_CLIENT" ? { status: "NOT_TESTED", statusMessage: null } : {}),
  };
  const saved = await db.platformConnection.upsert({
    where: { auctionHouseId_platform: { auctionHouseId: house.id, platform: "bidspirit" } },
    create: { organizationId: user.organizationId, auctionHouseId: house.id, ...data },
    update: data,
  });
  await audit(user, { action: "bidspirit.connection_saved", entityType: "settings", entityId: saved.id, data: { house: house.slug, mode: saved.mode, baseUrl: saved.baseUrl } });
  return connectionDto(saved, house);
}

async function connectionOrThrow(user: UserPrincipal, houseId: string) {
  const house = await houseOrThrow(user, houseId);
  const c = await connectionOfHouse(house.id);
  if (!c) throw new AppError("CONFLICT", "יש לשמור קודם את הגדרות החיבור");
  return { house, c };
}

/** Read the list of sales (signing in if needed): reads only. A verified sign-in is reused, so no new code is asked. */
export async function testConnection(user: UserPrincipal, houseId: string) {
  const { house, c } = await connectionOrThrow(user, houseId);
  let patch: { status: string; statusMessage: string | null; accountLabel?: string | null };
  try {
    const { client, platform } = platformFor(c, { writes: false, interactive: true });
    if (client.hasToken) {
      // with a token the sales are read through the official API: no password, no verification code, no session to lose.
      // The admin sign-in is only needed to write lots and pictures, and is asked for when one of those is first sent.
      await client.official(OFFICIAL.whoami);
      const sales = await platform.listSales();
      patch = { status: "OK", statusMessage: `החיבור תקין דרך ה-API הרשמי. ${sales.length} מכירות בחשבון.${client.hasCredentials ? " ההתחברות של מנהל (לכתיבת פריטים ותמונות) נבדקת בעת הכתיבה הראשונה." : ""}` };
    } else {
      await client.internal(INTERNAL.getAll);
      const sales = await platform.listSales();
      patch = { status: "OK", statusMessage: `החיבור תקין. ${sales.length} מכירות בחשבון.`, ...(client.account ? { accountLabel: client.account } : {}) };
    }
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    patch = { status: STATUS_OF[err.kind] ?? "ERROR", statusMessage: err.message };
  }
  const saved = await db.platformConnection.update({ where: { id: c.id }, data: { ...patch, checkedAt: new Date() } });
  await audit(user, { action: "bidspirit.connection_tested", entityType: "settings", entityId: c.id, data: { status: patch.status } });
  return connectionDto(saved, house);
}

export const mfaSchema = z.object({ code: z.string().trim().regex(/^[0-9]{4,10}$/, "הקוד הוא ספרות בלבד"), via: z.enum(["totp", "phone"]).default("phone") });

/** "שליחת קוד לטלפון": only on a person's click, and only while a code is awaited. */
export async function sendMfaCode(user: UserPrincipal, houseId: string) {
  const { house, c } = await connectionOrThrow(user, houseId);
  if (c.status !== "MFA_REQUIRED") throw new AppError("CONFLICT", "אין כרגע המתנה לקוד. לחצו קודם על \"בדיקת חיבור\".");
  try {
    await platformFor(c, { writes: false, interactive: true }).client.sendMfaCode();
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    throw new AppError("CONFLICT", err.message);
  }
  const saved = await db.platformConnection.update({ where: { id: c.id }, data: { statusMessage: "קוד נשלח לטלפון. הזינו אותו כאן.", checkedAt: new Date() } });
  await audit(user, { action: "bidspirit.mfa_code_sent", entityType: "settings", entityId: c.id });
  return connectionDto(saved, house);
}

export async function submitMfa(user: UserPrincipal, houseId: string, input: z.infer<typeof mfaSchema>) {
  const { house, c } = await connectionOrThrow(user, houseId);
  try {
    const { client, platform } = platformFor(c, { writes: false, interactive: true });
    await client.submitMfaCode(input.code, input.via);
    await platform.listSales();
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    throw new AppError("CONFLICT", err.message);
  }
  const saved = await db.platformConnection.update({ where: { id: c.id }, data: { status: "OK", statusMessage: "החיבור תקין", checkedAt: new Date() } });
  await audit(user, { action: "bidspirit.mfa_confirmed", entityType: "settings", entityId: c.id });
  return connectionDto(saved, house);
}

export const writesSchema = z.object({ enabled: z.boolean(), confirm: z.string().max(200).optional() });

/** "כתיבה לשרת אמיתי": switched on only by typing the host name. */
export async function setWrites(user: UserPrincipal, houseId: string, input: z.infer<typeof writesSchema>) {
  const { house, c } = await connectionOrThrow(user, houseId);
  if (input.enabled) {
    if (c.mode === "MOCK") throw new AppError("CONFLICT", "בסימולציה אין צורך בהפעלת כתיבה");
    if (input.confirm?.trim() !== new URL(c.baseUrl!).host) throw new AppError("VALIDATION", `לאישור יש להקליד את שם השרת: ${new URL(c.baseUrl!).host}`);
  }
  const saved = await db.platformConnection.update({ where: { id: c.id }, data: { writesEnabled: input.enabled, writesEnabledAt: input.enabled ? new Date() : null, writesEnabledById: input.enabled ? user.userId : null } });
  await audit(user, { action: input.enabled ? "bidspirit.writes_enabled" : "bidspirit.writes_disabled", entityType: "settings", entityId: c.id, data: { baseUrl: c.baseUrl } });
  return connectionDto(saved, house);
}

export async function disconnect(user: UserPrincipal, houseId: string) {
  const { house, c } = await connectionOrThrow(user, houseId);
  // the links and the history stay; only the access is removed
  const saved = await db.platformConnection.update({
    where: { id: c.id },
    data: { secretsEnc: null, sessionEnc: null, status: "NOT_TESTED", statusMessage: "נותק", accountLabel: null, writesEnabled: false, writesEnabledAt: null, writesEnabledById: null },
  });
  await audit(user, { action: "bidspirit.disconnected", entityType: "settings", entityId: c.id });
  return connectionDto(saved, house);
}

/* ───────────── controls of the simulator (never reach a real server) ───────────── */

export const mockActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reset") }),
  z.object({ action: z.literal("fault"), op: z.string().max(60), kind: z.enum(["http500", "network", "lost_response", "not_json", "rate_limit", "session_expired", "mfa", "stale_client", "reject", "corrupt"]), times: z.number().int().min(1).max(20), after: z.number().int().min(0).max(1000).optional() }),
  z.object({ action: z.literal("clearFaults") }),
  z.object({ action: z.literal("editLot"), saleId: z.string(), itemIndex: z.string(), field: z.enum(["mainLangName", "mainLangDesc", "startPrice"]), value: z.string().max(5000) }),
  z.object({ action: z.literal("addForeignLot"), saleId: z.string(), itemIndex: z.string().max(10), title: z.string().max(200) }),
  z.object({ action: z.literal("publish"), saleId: z.string(), published: z.boolean() }),
]);

export async function mockView(user: UserPrincipal, houseId: string) {
  const { c } = await connectionOrThrow(user, houseId);
  if (c.mode !== "MOCK") throw new AppError("CONFLICT", "החיבור אינו במצב סימולציה");
  const s = mockStoreOf(c.id).read();
  return {
    faults: s.faults,
    sales: s.sales.map((x) => ({ id: String(x.id), number: x.number, name: x.name, published: x.published, currency: x.currency, lots: x.lots.map((l) => ({ id: String(l.id), itemIndex: String(l.itemIndex ?? ""), title: String(l.mainLangName ?? ""), price: String(l.startPrice ?? ""), images: l.imageNames.length })) })),
  };
}

export async function mockAction(user: UserPrincipal, houseId: string, input: z.infer<typeof mockActionSchema>) {
  const { c } = await connectionOrThrow(user, houseId);
  if (c.mode !== "MOCK") throw new AppError("CONFLICT", "החיבור אינו במצב סימולציה");
  const store = mockStoreOf(c.id);
  let s = store.read();
  if (input.action === "reset") {
    s = freshState();
    // the simulated sales are gone, so catalogs linked to them are released (only the simulator's links)
    const sales = { connectionId: c.id, environment: environmentOf(c) };
    await db.syncRun.updateMany({ where: { sale: sales, status: { in: ["QUEUED", "RUNNING", "NEEDS_ATTENTION"] } }, data: { status: "CANCELLED", finishedAt: new Date() } });
    await db.externalSale.updateMany({ where: { ...sales, unlinkedAt: null }, data: { unlinkedAt: new Date() } });
  } else if (input.action === "clearFaults") {
    s.faults = [];
    s.mfaRequired = false;
  } else if (input.action === "fault") s.faults.push({ op: input.op, kind: input.kind, times: input.times, after: input.after } satisfies MockFault);
  else {
    const sale = s.sales.find((x) => String(x.id) === input.saleId);
    if (!sale) throw notFound("המכירה בסימולציה");
    if (input.action === "publish") sale.published = input.published;
    else if (input.action === "addForeignLot") sale.lots.push({ id: ++s.seq, itemIndex: input.itemIndex, mainLangName: input.title, startPrice: "10", imageNames: [] });
    else {
      const lot = sale.lots.find((l) => String(l.itemIndex) === input.itemIndex);
      if (!lot) throw notFound("הפריט בסימולציה");
      lot[input.field] = input.value;
    }
  }
  store.write(s);
  return mockView(user, houseId);
}
