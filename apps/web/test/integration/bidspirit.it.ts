import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as source from "@/server/bidspirit/source";
import { db } from "@/server/db";
import { storage } from "@/server/storage";
import type { UserPrincipal } from "@/server/auth/principal";
import { canUser } from "@/server/auth/permissions";
import { JobDeferred, LeaseLost } from "@/server/jobs/queue";
import { assignToCatalog, setLotCommercialStatus } from "@/server/services/assignments";
import { createCatalog } from "@/server/services/catalogs";
import { createItem, updateItem } from "@/server/services/inventory";
import { approveReview } from "@/server/services/item-review";
import { setLotApproval } from "@/server/services/lot-approval";
import { dissolveLot, mergeLots, removeBookFromLot } from "@/server/services/lot-members";
import { setStartingPrice } from "@/server/services/lot-pricing";
import { moveLotToCatalog, setLotHidden, updateLot } from "@/server/services/lots";
import { moveLotInCatalog } from "@/server/services/lot-order";
import { setLotAssetHidden, softDeleteAssets } from "@/server/services/assets";
import { effectiveLotGallery } from "@/server/services/gallery";
import { renderFinal, wideCoverOf, widePreviewKey } from "@/server/services/designs";
import { loadCatalogLots } from "@/server/bidspirit/source";
import { connectionOfHouse, mockAction, mockStoreOf, saveConnection, setWrites, submitMfa } from "@/server/bidspirit/connection";
import { createSale, inspectSale, linkSale } from "@/server/bidspirit/sales";
import { checkRemote, processRun, resumeRun, startSync } from "@/server/bidspirit/sync";
import { catalogOverview, lotSyncDetail, runDetail } from "@/server/bidspirit/views";
import { lightLots, lotStamps } from "@/server/bidspirit/light-status";
import { reportMarkdown, runSmoke } from "@/server/bidspirit/smoke";
import { setItemTags } from "@/server/bidspirit/item-tags";
import { finalizeItem } from "@/server/services/finalizer";
import { applyOutputs } from "@/server/services/ai-outputs";
import { PIPELINE_DEFAULTS } from "@/server/ai/pipeline-settings";
import { setProviderOverride } from "@/server/ai/providers";
import type { AiProvider, ProviderRequest } from "@/server/ai/providers/types";
import { autoSyncSale, setAutoSync } from "@/server/bidspirit/auto";
import { consignorSellers, houseSellers, sellerAction, sellerLinks } from "@/server/bidspirit/sellers";
import { createConsignor } from "@/server/services/consignors";
import { MOCK_MFA_CODE, type FaultKind, type MockSale } from "@/server/bidspirit/mock";
import type { LotPayload } from "@/server/bidspirit/mapper";
import { consignorOf, hasDb, makeOrg } from "./helpers";

process.env.BIDSPIRIT_MOCK_DIR = path.resolve(__dirname, "../../.data/it-bidspirit-mock");

/*
 * The whole path from approved books to a verified platform catalog, against the in-process mock (the real client and
 * adapter run unchanged). Numbers in the test names are the 20 required scenarios.
 */

/** the tag choice never calls a real model in tests */
const tagModel: AiProvider & { requests: ProviderRequest[] } = {
  name: "openai",
  model: "fake-tags",
  requests: [],
  async generate(req) {
    this.requests.push(req);
    // one real code twice and one invented: only the real one, once, may reach the platform
    return { text: JSON.stringify({ tags: ["judaica_books", "judaica_books", "judaica_kabala", "judaica_cups"] }), usage: null, model: "fake-tags", requestId: null, finish: "stop" };
  },
};
setProviderOverride(tagModel);

type Org = Awaited<ReturnType<typeof makeOrg>>;
let photoNumber = 0;

async function realPhoto(organizationId: string, itemId: string, category: "COVER" | "INTERIOR" = "INTERIOR") {
  const n = ++photoNumber;
  const bytes = await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: (n * 37) % 255, g: (n * 71) % 255, b: (n * 13) % 255 } } }).jpeg().toBuffer();
  const key = `it/bidspirit/${randomUUID()}.jpg`;
  await storage().putBuffer(key, bytes, "image/jpeg");
  const asset = await db.photoAsset.create({
    data: {
      organizationId,
      inventoryItemId: itemId,
      category,
      captureId: randomUUID(),
      source: "IMPORT",
      sequence: n,
      sortOrder: n,
      capturedAt: new Date(),
      files: { create: [{ role: "PRIMARY", originalFilename: `p${n}.jpg`, mimeType: "image/jpeg", extension: "jpg", sizeBytes: BigInt(bytes.length), sha256: createHash("sha256").update(bytes).digest("hex"), storageKey: key, uploadStatus: "VERIFIED", verifiedAt: new Date() }] },
    },
  });
  await db.inventoryItem.update({ where: { id: itemId }, data: { photoCount: { increment: 1 } } });
  return { asset, key };
}

/** A photographed, analysed and approved book. */
async function readyBook(admin: UserPrincipal, title: string, photos = 2, consignorId?: string) {
  const { item } = await createItem(admin, { title, consignorId: consignorId ?? (await consignorOf(admin)), catalogHeadline: `כותרת: ${title}`, catalogDescription: `תיאור מלא של ${title}.\nשורה שנייה עם "מירכאות" ו־מקף.`, conditionNotes: "מצב טוב", opId: randomUUID() });
  const made = [];
  for (let i = 0; i < photos; i++) made.push(await realPhoto(admin.organizationId, item.id, i === 0 ? "COVER" : "INTERIOR"));
  await db.inventoryItem.update({ where: { id: item.id }, data: { photoStatus: "COMPLETED", photoCompletedAt: new Date(), aiStatus: "COMPLETED", aiCompletedAt: new Date() } });
  await approve(admin, item.id);
  return { itemId: item.id, photos: made };
}

async function approve(admin: UserPrincipal, itemId: string) {
  const item = await db.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
  await approveReview(admin, itemId, { detailsVersion: item.detailsVersion });
}

async function readyLot(admin: UserPrincipal, catalogId: string, title: string, price = "100", photos = 2) {
  const book = await readyBook(admin, title, photos);
  const lot = await assignToCatalog(admin, book.itemId, { catalogId });
  await setStartingPrice(admin, lot.id, { price });
  return { lotId: lot.id, ...book };
}

async function setup(tag: string) {
  const org = await makeOrg(tag);
  const catalog = await createCatalog(org.admin, { auctionHouseId: org.house.id, number: `B${Date.now() % 100000}`, name: `קטלוג ${tag}` });
  await saveConnection(org.admin, org.house.id, { mode: "MOCK" });
  const connection = (await connectionOfHouse(org.house.id))!;
  await sellerAction(org.admin, await consignorOf(org.admin), { action: "link", houseId: org.house.id, sellerId: "900" });
  return { org, catalog, connection, mock: mockStoreOf(connection.id) };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const link = (s: Setup, saleId = "227") => linkSale(s.org.admin, s.catalog.id, { saleId });
const remoteSale = (s: Setup, id = "227"): MockSale => s.mock.read().sales.find((x) => String(x.id) === id)!;
// a catalog opened now carries its headline at the top of the description, and the title field empty
const headline = (l: Record<string, unknown>) => String(l.mainLangName || (/^<b>(.*?)<\/b>/.exec(String(l.mainLangDesc ?? ""))?.[1] ?? ""));
const remoteLot = (s: Setup, itemIndex: number) => remoteSale(s).lots.find((l) => String(l.itemIndex) === String(itemIndex))!;
const calls = (s: Setup, part: string) => Object.entries(s.mock.read().calls).filter(([k]) => k.includes(part)).reduce((n, [, v]) => n + v, 0);

function fault(s: Setup, op: string, kind: FaultKind, times = 1, after = 0) {
  const state = s.mock.read();
  state.faults.push({ op, kind, times, after });
  s.mock.write(state);
}

/** Runs a synchronization to its end the way the worker would, without waiting out the retry delays. */
async function drain(runId: string) {
  for (let i = 0; i < 40; i++) {
    try {
      await processRun(runId);
    } catch (err) {
      if (!(err instanceof JobDeferred)) throw err;
      await db.syncRunItem.updateMany({ where: { runId }, data: { nextAttemptAt: null } });
      continue;
    }
    break;
  }
  return db.syncRun.findUniqueOrThrow({ where: { id: runId }, include: { items: { orderBy: { lotNumber: "asc" } } } });
}

async function sync(s: Setup, input: Parameters<typeof startSync>[2] = {}) {
  const r = await startSync(s.org.admin, s.catalog.id, input);
  expect(r.runId).not.toBeNull();
  return drain(r.runId!);
}

const notReady = (s: Setup, input: Parameters<typeof startSync>[2] = {}) =>
  startSync(s.org.admin, s.catalog.id, input).then(
    () => Promise.reject(new Error("expected the sync to be blocked")),
    (err: { details?: { code?: string; issues?: { type: string; lotId: string; href: string }[] } }) => err.details!,
  );

describe.skipIf(!hasDb)("bidspirit: first upload", () => {
  let s: Setup;
  const lots: Awaited<ReturnType<typeof readyLot>>[] = [];
  beforeAll(async () => {
    s = await setup("bs-first");
    for (let i = 1; i <= 3; i++) lots.push(await readyLot(s.org.admin, s.catalog.id, `ספר ${i}`, String(100 * i)));
    await link(s);
  });

  it("2. one unapproved lot blocks the whole first upload, and nothing is written", async () => {
    await updateItem(s.org.admin, lots[1]!.itemId, { catalogDescription: "תיאור ששונה אחרי האישור" });
    const before = calls(s, "saveAuctionLot");
    const d = await notReady(s);
    expect(d.code).toBe("NOT_READY");
    expect(d.issues!.map((i) => [i.type, i.lotId])).toEqual([["APPROVAL", lots[1]!.lotId]]);
    expect(d.issues![0]!.href).toBe(`/lots/${lots[1]!.lotId}`);
    expect(calls(s, "saveAuctionLot")).toBe(before);
    await approve(s.org.admin, lots[1]!.itemId);
  });

  it("3. a missing picture file blocks the upload", async () => {
    const key = lots[2]!.photos[1]!.key;
    const bytes = await storage().getBuffer(key);
    await storage().delete(key);
    const d = await notReady(s);
    expect(d.issues!.map((i) => i.type)).toEqual(["IMAGES"]);
    await storage().putBuffer(key, bytes, "image/jpeg");
  });

  it("4. a missing or fractional price blocks the upload", async () => {
    await setStartingPrice(s.org.admin, lots[0]!.lotId, { price: null });
    expect((await notReady(s)).issues!.map((i) => i.type)).toEqual(["PRICE"]);
    await setStartingPrice(s.org.admin, lots[0]!.lotId, { price: "99.50" });
    expect((await notReady(s)).issues!.map((i) => i.type)).toEqual(["PRICE"]);
    await setStartingPrice(s.org.admin, lots[0]!.lotId, { price: "100" });
  });

  it("only a system admin may send, even if someone else was granted the permission by other means", async () => {
    for (const user of [s.org.editor, s.org.viewer, s.org.photographer, s.org.warehouse]) {
      await expect(startSync(user, s.catalog.id, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
      const granted = { ...user, extraPermissions: ["bidspirit.sync", "bidspirit.approve"] } as UserPrincipal;
      await expect(startSync(granted, s.catalog.id, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(canUser(granted, "bidspirit.sync")).toBe(false);
      expect(canUser(granted, "bidspirit.approve")).toBe(false);
    }
    expect(canUser(s.org.admin, "bidspirit.sync")).toBe(true);
  });

  it("19. a second synchronization cannot start while one is unfinished", async () => {
    const results = await Promise.allSettled([startSync(s.org.admin, s.catalog.id, {}), startSync(s.org.admin, s.catalog.id, {})]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await db.syncRun.count({ where: { sale: { catalogId: s.catalog.id } } })).toBe(1);
  });

  it("1. an approved catalog is uploaded, read back and verified", async () => {
    const run = await db.syncRun.findFirstOrThrow({ where: { sale: { catalogId: s.catalog.id } } });
    const done = await drain(run.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(done.items.map((i) => [i.status, i.action])).toEqual([["DONE", "CREATE"], ["DONE", "CREATE"], ["DONE", "CREATE"]]);
    const remote = remoteSale(s).lots;
    expect(remote.map((l) => [l.itemIndex, l.startPrice, l.imageNames.length])).toEqual([["1", "100", 2], ["2", "200", 2], ["3", "300", 2]]);
    expect(remote[0]!.mainLangName).toBe("");
    expect(headline(remote[0]!)).toBe("כותרת: ספר 1");
    expect(remote[0]!.mainLangDesc).toContain("<br />שורה שנייה עם &quot;מירכאות&quot;");
    const overview = await catalogOverview(s.org.admin, s.catalog.id);
    expect(overview.counts).toMatchObject({ total: 3, synced: 3, failed: 0, changed: 0 });
    // the light reading says the same when everything is up to date
    const lightDone = await catalogOverview(s.org.admin, s.catalog.id, { light: true });
    expect(lightDone.counts).toEqual(overview.counts);
    expect(overview.link!.firstSyncCompletedAt).not.toBeNull();
    expect(done.summary).toMatchObject({ avotLots: 3, remoteLots: 3, missingRemote: [], duplicateNumbers: [] });
  });

  it("7. the original upload is stored and can never be rewritten", async () => {
    const row = await db.externalLot.findFirstOrThrow({ where: { lotId: lots[0]!.lotId } });
    const original = row.originalSnapshot as unknown as LotPayload & { externalId: string };
    expect(original.fields.startPrice).toBe("100");
    expect(original.images).toHaveLength(2);
    expect(original.externalId).toBe(row.externalId);
    await expect(db.externalLot.update({ where: { id: row.id }, data: { originalSnapshot: { changed: true } } })).rejects.toThrow();
  });

  it("15. synchronizing again with no change does nothing", async () => {
    const before = calls(s, "saveAuctionLot") + calls(s, "uploadFile");
    expect(await startSync(s.org.admin, s.catalog.id, {})).toMatchObject({ runId: null, lots: 0 });
    // an internal note is not published, so it is not a change
    await updateItem(s.org.admin, lots[0]!.itemId, { internalNotes: "הערה פנימית" });
    expect(await startSync(s.org.admin, s.catalog.id, {})).toMatchObject({ runId: null });
    expect(calls(s, "saveAuctionLot") + calls(s, "uploadFile")).toBe(before);
  });

  it("8, 9, 10. a price change waits, and only that lot is updated", async () => {
    await setStartingPrice(s.org.admin, lots[1]!.lotId, { price: "250" });
    const view = await lotSyncDetail(s.org.admin, lots[1]!.lotId);
    expect(view.linked && view.view!.state).toBe("CHANGED");
    expect(view.linked && view.view!.diff!.fields).toEqual([{ field: "startPrice", label: "מחיר פתיחה", before: "200", after: "250" }]);
    const saves = calls(s, "saveAuctionLot");
    const uploads = calls(s, "uploadFile");
    const id = remoteLot(s, 2).id;
    const run = await sync(s);
    expect(run.items.map((i) => [i.lotNumber, i.action])).toEqual([[2, "UPDATE"]]);
    expect(calls(s, "saveAuctionLot")).toBe(saves + 1);
    expect(calls(s, "uploadFile")).toBe(uploads);
    expect(remoteSale(s).lots).toHaveLength(3);
    expect(remoteLot(s, 2)).toMatchObject({ id, startPrice: "250" });
    const row = await db.externalLot.findFirstOrThrow({ where: { lotId: lots[1]!.lotId } });
    expect((row.originalSnapshot as unknown as LotPayload).fields.startPrice).toBe("200");
    expect((row.syncedSnapshot as unknown as LotPayload).fields.startPrice).toBe("250");
  });

  it("11. a replaced picture is deleted only with approval and nothing is duplicated", async () => {
    const replaced = lots[0]!.photos[1];
    const namesBefore = [...remoteLot(s, 1).imageNames];
    await softDeleteAssets(s.org.admin, [replaced!.asset.id]);
    await realPhoto(s.org.org.id, lots[0]!.itemId);
    const uploads = calls(s, "uploadFile");
    const refused = await sync(s);
    expect(refused.items[0]).toMatchObject({ status: "CONFLICT" });
    expect(remoteLot(s, 1).imageNames).toEqual(namesBefore);
    expect(calls(s, "uploadFile")).toBe(uploads);
    const run = await sync(s, { approvals: { removeImages: true } });
    expect(run.status).toBe("SUCCEEDED");
    expect(calls(s, "uploadFile")).toBe(uploads + 1);
    const after = remoteLot(s, 1).imageNames;
    expect(after).toHaveLength(2);
    expect(after[0]).toBe(namesBefore[0]);
    expect(after).not.toContain(namesBefore[1]);
  });

  it("18. an unapproved change cannot be sent", async () => {
    await updateItem(s.org.admin, lots[2]!.itemId, { catalogHeadline: "כותרת שעוד לא אושרה" });
    const view = await lotSyncDetail(s.org.admin, lots[2]!.lotId);
    expect(view.linked && view.view).toMatchObject({ state: "WAITING_APPROVAL", canSync: false });
    expect((await notReady(s, { kind: "LOTS", lotIds: [lots[2]!.lotId] })).code).toBe("NOT_READY");
    const r = await startSync(s.org.admin, s.catalog.id, {});
    expect(r.runId).toBeNull();
    expect(r.skipped.map((i) => i.type)).toEqual(["APPROVAL"]);
    expect(headline(remoteLot(s, 3))).toBe("כותרת: ספר 3");
    await approve(s.org.admin, lots[2]!.itemId);
    expect((await sync(s, { kind: "LOTS", lotIds: [lots[2]!.lotId] })).status).toBe("SUCCEEDED");
    expect(headline(remoteLot(s, 3))).toBe("כותרת שעוד לא אושרה");
  });

  it("16. an edit made while a run is working is not mixed into it", async () => {
    await setStartingPrice(s.org.admin, lots[0]!.lotId, { price: "111" });
    const r = await startSync(s.org.admin, s.catalog.id, {});
    await setStartingPrice(s.org.admin, lots[0]!.lotId, { price: "122" });
    const run = await drain(r.runId!);
    expect(run.status).toBe("SUCCEEDED");
    expect(remoteLot(s, 1).startPrice).toBe("111");
    const view = await lotSyncDetail(s.org.admin, lots[0]!.lotId);
    expect(view.linked && view.view!.state).toBe("CHANGED");
    await sync(s);
    expect(remoteLot(s, 1).startPrice).toBe("122");
  });

  it("17. a change made directly on the platform is detected and not silently overwritten", async () => {
    const state = s.mock.read();
    const lot = state.sales[0]!.lots.find((l) => l.itemIndex === "2")!;
    lot.mainLangName = "שונה בביטספיריט";
    lot.secondLangName = "English name set there";
    s.mock.write(state);
    expect(await checkRemote(s.org.admin, s.catalog.id)).toMatchObject({ changed: 1 });
    const view = await lotSyncDetail(s.org.admin, lots[1]!.lotId);
    expect(view.linked && view.view!.state).toBe("CONFLICT");
    await setStartingPrice(s.org.admin, lots[1]!.lotId, { price: "260" });
    const refused = await sync(s);
    expect(refused.items[0]!.status).toBe("CONFLICT");
    expect(remoteLot(s, 2)).toMatchObject({ mainLangName: "שונה בביטספיריט", startPrice: "250" });
    const run = await sync(s, { kind: "RETRY", approvals: { overwriteRemote: true } });
    expect(run.status).toBe("SUCCEEDED");
    // our fields are back; a field AVOT does not manage is preserved
    expect(remoteLot(s, 2)).toMatchObject({ mainLangName: "", startPrice: "260", secondLangName: "English name set there" });
  });

  it("20. a lot that does not read back as sent is not marked synchronized", async () => {
    await updateItem(s.org.admin, lots[0]!.itemId, { catalogDescription: "תיאור חדש וארוך מספיק כדי להיקטע בדרך" });
    await approve(s.org.admin, lots[0]!.itemId);
    fault(s, "saveAuctionLot", "corrupt");
    const run = await sync(s);
    expect(run.status).toBe("FAILED");
    expect(run.items[0]).toMatchObject({ status: "FAILED", errorKind: "manual" });
    expect(run.items[0]!.error).toContain("תיאור");
    const view = await lotSyncDetail(s.org.admin, lots[0]!.lotId);
    expect(view.linked && view.view!.state).toBe("ERROR");
    expect(view.linked && view.verification!.checks.find((c) => c.field === "mainLangDesc")!.result).toBe("mismatch");
    // what is on the platform is the half-written text: replacing it is a retry the person approves
    const retried = await sync(s, { kind: "RETRY", approvals: { overwriteRemote: true } });
    expect(retried.status).toBe("SUCCEEDED");
  });
});

describe.skipIf(!hasDb)("bidspirit: a combined lot", () => {
  let s: Setup;
  let lotId: string;
  const books: Awaited<ReturnType<typeof readyLot>>[] = [];
  beforeAll(async () => {
    s = await setup("bs-combined");
    books.push(await readyLot(s.org.admin, s.catalog.id, "ספר א", "100", 4));
    books.push(await readyLot(s.org.admin, s.catalog.id, "ספר ב", "100", 3));
    books.push(await readyLot(s.org.admin, s.catalog.id, "ספר ג", "100", 5));
    lotId = books[0]!.lotId;
    await mergeLots(s.org.admin, { catalogId: s.catalog.id, lotIds: books.map((b) => b.lotId), keepLotId: lotId, startingPrice: "500" });
    await updateLot(s.org.admin, lotId, { title: "שלושה ספרים", description: "תיאור משותף לשלושת הספרים" });
    await link(s);
  });

  it("a combined lot needs its own approval", async () => {
    expect((await notReady(s)).issues!.map((i) => i.type)).toEqual(["APPROVAL"]);
    await setLotApproval(s.org.admin, lotId, { approve: true });
    // the approval starts the lot's designed cover; the upload waits for it
    expect((await notReady(s)).issues!.map((i) => i.type)).toEqual(["COVER"]);
    // this lot is published with the plain photographs
    await db.itemDesign.updateMany({ where: { lotId }, data: { plainChosen: true } });
  });

  it("5, 6. three books go up as ONE lot with all 12 pictures in order", async () => {
    const run = await sync(s);
    expect(run.status).toBe("SUCCEEDED");
    const remote = remoteSale(s).lots;
    expect(remote).toHaveLength(1);
    expect(remote[0]).toMatchObject({ itemIndex: "1", mainLangName: "", mainLangDesc: "<b>שלושה ספרים</b> <br /><br />תיאור משותף לשלושת הספרים", startPrice: "500" });
    expect(remote[0]!.imageNames).toHaveLength(12);
    // created with the first inventory number only, then brought to the whole list by the update that follows (never created long):
    // three saves = the create, the update to the whole list, and the tags chosen for the lot (a single-book lot needs two)
    expect(calls(s, "saveAuctionLot")).toBe(3);
    expect(String(remote[0]!.internalCatalogNumber).split(",")).toHaveLength(3);
    const row = await db.externalLot.findFirstOrThrow({ where: { lotId }, include: { images: { orderBy: { position: "asc" } } } });
    expect(row.images.map((i) => i.remoteName)).toEqual(remote[0]!.imageNames);
    expect(row.images.map((i) => i.inventoryItemId)).toEqual([...Array(4).fill(books[0]!.itemId), ...Array(3).fill(books[1]!.itemId), ...Array(5).fill(books[2]!.itemId)]);
    expect(row.images.filter((i) => i.isMain)).toHaveLength(1);
    expect(row.images[0]!.isMain).toBe(true);
    const state = s.mock.read();
    expect(row.images.map((i) => state.pictures[`${remote[0]!.id}/${i.remoteName}`])).toEqual(row.images.map((i) => i.contentHash));
  });

  it("14. a change that is sent marks the whole lot; changing the pictures' order uploads nothing", async () => {
    // the condition is not sent separately: a book's notes alone change nothing on the platform
    await updateItem(s.org.admin, books[1]!.itemId, { conditionNotes: "קרע קטן בדף השער" });
    await approve(s.org.admin, books[1]!.itemId);
    let view = await lotSyncDetail(s.org.admin, lotId);
    expect(view.linked && view.view!.state).toBe("SYNCED");

    await updateLot(s.org.admin, lotId, { description: "תיאור מעודכן לשלושה ספרים" });
    view = await lotSyncDetail(s.org.admin, lotId);
    expect(view.linked && view.view!.state).toBe("WAITING_APPROVAL");
    await setLotApproval(s.org.admin, lotId, { approve: true });
    await db.itemDesign.updateMany({ where: { lotId }, data: { plainChosen: true } });
    view = await lotSyncDetail(s.org.admin, lotId);
    expect(view.linked && view.view!.state).toBe("CHANGED");
    expect(view.linked && view.view!.changes).toContain("תיאור השתנה");
    const uploads = calls(s, "uploadFile");
    expect((await sync(s)).status).toBe("SUCCEEDED");
    expect(calls(s, "uploadFile")).toBe(uploads);

    // the 12th picture becomes the main one
    const last = books[2]!.photos[4]!.asset.id;
    await db.lot.update({ where: { id: lotId }, data: { primaryAssetId: last } });
    const before = [...remoteSale(s).lots[0]!.imageNames];
    expect((await sync(s)).status).toBe("SUCCEEDED");
    expect(calls(s, "uploadFile")).toBe(uploads);
    expect(remoteSale(s).lots[0]!.imageNames).toEqual([before[11], ...before.slice(0, 11)]);
  });

  it("removing a book updates the same platform lot, deleting its pictures only with approval", async () => {
    const id = remoteSale(s).lots[0]!.id;
    await removeBookFromLot(s.org.admin, lotId, books[2]!.itemId);
    await updateLot(s.org.admin, lotId, { description: "תיאור לשני ספרים" });
    await db.lot.update({ where: { id: lotId }, data: { primaryAssetId: null, descriptionNeedsUpdate: false } });
    await setLotApproval(s.org.admin, lotId, { approve: true });
    await db.itemDesign.updateMany({ where: { lotId }, data: { plainChosen: true } });
    const r = await startSync(s.org.admin, s.catalog.id, { kind: "LOTS", lotIds: [lotId] });
    const refused = await drain(r.runId!);
    expect(refused.items[0]!.status).toBe("CONFLICT");
    expect(remoteSale(s).lots.find((l) => l.id === id)!.imageNames).toHaveLength(12);
    const run = await sync(s, { kind: "LOTS", lotIds: [lotId], approvals: { removeImages: true } });
    expect(run.status).toBe("SUCCEEDED");
    expect(remoteSale(s).lots.find((l) => l.id === id)!.imageNames).toHaveLength(7);
  });
});

describe.skipIf(!hasDb)("a combined lot of many photographs", () => {
  it("publishes one lot's worth of pictures, shared between the books, until a person chooses", async () => {
    const s = await setup("bs-many");
    const books = [await readyLot(s.org.admin, s.catalog.id, "ספר א", "100", 14), await readyLot(s.org.admin, s.catalog.id, "ספר ב", "100", 11), await readyLot(s.org.admin, s.catalog.id, "ספר ג", "100", 2)];
    const lotId = books[0]!.lotId;
    await mergeLots(s.org.admin, { catalogId: s.catalog.id, lotIds: books.map((b) => b.lotId), keepLotId: lotId, startingPrice: "500" });
    const perBook = async () => {
      const pictures = (await effectiveLotGallery(lotId)).pictures;
      return books.map((b) => pictures.filter((p) => p.inventoryItemId === b.itemId).length);
    };
    expect(await perBook()).toEqual([5, 5, 2]);
    // a stray row that chooses nothing does not bring everything back
    await db.lotDisplayAsset.create({ data: { lotId, assetId: books[0]!.photos[0]!.asset.id } });
    expect(await perBook()).toEqual([5, 5, 2]);
    // showing one more is the person's choice, on top of what was there
    await setLotAssetHidden(s.org.admin, lotId, books[0]!.photos[13]!.asset.id, false);
    expect(await perBook()).toEqual([6, 5, 2]);
  });
});

describe.skipIf(!hasDb)("bidspirit: the designed cover", () => {
  it("a current cover is the first picture; a re-made one replaces it", async () => {
    const s = await setup("bs-cover");
    const books = [await readyLot(s.org.admin, s.catalog.id, "ספר א", "100", 2), await readyLot(s.org.admin, s.catalog.id, "ספר ב", "100", 2)];
    const lotId = books[0]!.lotId;
    await mergeLots(s.org.admin, { catalogId: s.catalog.id, lotIds: books.map((b) => b.lotId), keepLotId: lotId, startingPrice: "300" });
    await updateLot(s.org.admin, lotId, { title: "שני ספרים", description: "תיאור משותף לשני הספרים" });
    await setLotApproval(s.org.admin, lotId, { approve: true });
    const design = await db.itemDesign.findFirstOrThrow({ where: { lotId } });
    await renderFinal(design.id);
    const ready = await db.itemDesign.findUniqueOrThrow({ where: { id: design.id } });
    expect(ready.status).toBe("READY");
    // every lot is shown large on the platform: its cover is the wide picture; without a large display, the ordinary one
    const wideCover = (await wideCoverOf(ready))!;
    expect(wideCover).not.toBeNull();
    const coverKey = async (largeDisplay: boolean) => (await loadCatalogLots(s.org.org.id, s.catalog.id, { pictures: "catalog", includeCover: true, largeDisplay }, [lotId]))[0]!.source.images[0]!.storageKey;
    expect(await coverKey(true)).toBe(wideCover.key);
    expect(await coverKey(false)).toBe(ready.finalKey);
    await link(s);
    expect((await sync(s)).status).toBe("SUCCEEDED");
    const row = await db.externalLot.findFirstOrThrow({ where: { lotId }, include: { images: { orderBy: { position: "asc" } } } });
    expect(row.images).toHaveLength(5);
    expect(row.images[0]).toMatchObject({ sourceKey: `d:${design.id}`, isMain: true });
    expect(remoteSale(s).lots[0]!.imageNames[0]).toBe(row.images[0]!.remoteName);

    // a new title makes the published cover out of date: the lot waits instead of losing its cover
    await updateLot(s.org.admin, lotId, { title: "שני ספרים נדירים" });
    await setLotApproval(s.org.admin, lotId, { approve: true });
    const waiting = await lotSyncDetail(s.org.admin, lotId);
    expect(waiting.linked && waiting.view!.canSync).toBe(false);
    await renderFinal(design.id);
    const run = await sync(s, { approvals: { removeImages: true } });
    expect(run.status).toBe("SUCCEEDED");
    expect(remoteSale(s).lots[0]!.imageNames).toHaveLength(5);
    expect(remoteSale(s).lots[0]!.imageNames[0]).not.toBe(row.images[0]!.remoteName);
  });
});

describe.skipIf(!hasDb)("bidspirit: failures and recovery", () => {
  const fresh = async (tag: string, count = 2, photos = 3) => {
    const s = await setup(tag);
    for (let i = 1; i <= count; i++) await readyLot(s.org.admin, s.catalog.id, `ספר ${i}`, "100", photos);
    await link(s);
    return s;
  };
  const exact = (s: Setup, count: number, photos: number) => {
    expect(remoteSale(s).lots.map((l) => l.imageNames.length)).toEqual(Array(count).fill(photos));
    expect(Object.keys(s.mock.read().pictures)).toHaveLength(count * photos);
  };

  it("12. a failure in the middle of the pictures is retried without duplicates", async () => {
    const s = await fresh("bs-retry");
    fault(s, "uploadFileFromBinaryData", "http500", 1, 1);
    fault(s, "addToLot", "network", 1, 3);
    const run = await sync(s);
    expect(run.status).toBe("SUCCEEDED");
    expect(run.items.some((i) => i.attempts > 0)).toBe(true);
    exact(s, 2, 3);
  });

  it("13. lost answers (lot created, picture attached) never create a second copy", async () => {
    const s = await fresh("bs-lost");
    fault(s, "saveAuctionLot", "lost_response");
    fault(s, "addToLot", "lost_response", 1, 1);
    fault(s, "setImageInd", "lost_response");
    const run = await sync(s);
    expect(run.status).toBe("SUCCEEDED");
    exact(s, 2, 3);
  });

  it("an answer that is not JSON, after the platform saved the lot, is recovered in the same run: the lot is found, taken, finished; never a second copy", async () => {
    const s = await fresh("bs-notjson");
    fault(s, "saveAuctionLot", "not_json");
    const run = await sync(s);
    expect(run.status).toBe("SUCCEEDED");
    expect(run.items.every((i) => i.attempts === 0)).toBe(true); // no failed attempt, no retry
    exact(s, 2, 3);
    const first = run.items.find((i) => i.lotNumber === 1)!;
    expect(JSON.stringify(first.log)).toContain("נמצא ונמשך");
  });

  it("an answer that is not JSON on an UPDATE whose values did land is accepted (the run succeeds, nothing is sent twice)", async () => {
    const s = await fresh("bs-notjson-upd");
    await sync(s);
    const lot = await db.lot.findFirstOrThrow({ where: { catalogId: s.catalog.id, lotNumber: 1 } });
    await setStartingPrice(s.org.admin, lot.id, { price: "777" });
    fault(s, "saveAuctionLot", "not_json");
    const saves = calls(s, "saveAuctionLot");
    const run = await sync(s);
    expect(run.status).toBe("SUCCEEDED");
    expect(run.items.every((i) => i.attempts === 0)).toBe(true);
    expect(calls(s, "saveAuctionLot")).toBe(saves + 1);
    expect(remoteLot(s, 1)).toMatchObject({ startPrice: "777" });
    exact(s, 2, 3);
  });

  it("13. a run interrupted between lots continues where it stopped", async () => {
    const s = await fresh("bs-crash", 3, 2);
    const { runId } = await startSync(s.org.admin, s.catalog.id, {});
    let beats = 0;
    await expect(processRun(runId!, async () => ++beats <= 1)).rejects.toBeInstanceOf(LeaseLost);
    expect(remoteSale(s).lots).toHaveLength(1);
    expect((await catalogOverview(s.org.admin, s.catalog.id)).link!.firstSyncCompletedAt).toBeNull();
    const run = await drain(runId!);
    expect(run.status).toBe("SUCCEEDED");
    exact(s, 3, 2);
  });

  it("a partly failed first upload is not reported as uploaded, and continues safely", async () => {
    const s = await fresh("bs-partial", 3, 2);
    // the saves in order: lot 1, its tags (chosen now: these books have none yet), then lot 2
    fault(s, "saveAuctionLot", "reject", 1, 2);
    const run = await sync(s);
    expect(run.status).toBe("PARTIAL");
    expect(run.items.map((i) => i.status)).toEqual(["DONE", "FAILED", "DONE"]);
    expect((await catalogOverview(s.org.admin, s.catalog.id)).link!.firstSyncCompletedAt).toBeNull();
    const again = await sync(s);
    expect(again.status).toBe("SUCCEEDED");
    expect(again.items.map((i) => i.action)).toEqual(["NOOP", "CREATE", "NOOP"]);
    expect((await catalogOverview(s.org.admin, s.catalog.id)).link!.firstSyncCompletedAt).not.toBeNull();
  });

  it("an ended session is renewed; a rate limit waits; a corrupt file fails only its lot", async () => {
    const s = await fresh("bs-session", 2, 2);
    fault(s, "saveAuctionLot", "session_expired");
    fault(s, "uploadFileFromBinaryData", "rate_limit");
    const first = await sync(s);
    expect(first.status).toBe("SUCCEEDED");
    exact(s, 2, 2);

    const lot = await db.lot.findFirstOrThrow({ where: { catalogId: s.catalog.id, lotNumber: 2 } });
    const broken = await realPhoto(s.org.org.id, lot.inventoryItemId);
    await storage().putBuffer(broken.key, Buffer.from("not an image"), "image/jpeg");
    const run = await sync(s);
    expect(run.items[0]).toMatchObject({ status: "FAILED", errorKind: "manual" });
    expect(run.items[0]!.error).toContain("פגום");
    exact(s, 2, 2);
  });

  it("a verification code stops the run until a person enters it, without login loops", async () => {
    const s = await fresh("bs-mfa", 1, 2);
    fault(s, "saveAuctionLot", "mfa");
    const { runId } = await startSync(s.org.admin, s.catalog.id, {});
    await processRun(runId!);
    expect((await runDetail(s.org.admin, runId!)).status).toBe("NEEDS_ATTENTION");
    expect((await connectionOfHouse(s.org.house.id))!.status).toBe("MFA_REQUIRED");
    await expect(startSync(s.org.admin, s.catalog.id, {})).rejects.toMatchObject({ details: { code: "SYNC_ACTIVE" } });
    await submitMfa(s.org.admin, s.org.house.id, { code: MOCK_MFA_CODE, via: "totp" });
    await resumeRun(s.org.admin, runId!);
    expect((await drain(runId!)).status).toBe("SUCCEEDED");
    exact(s, 1, 2);
  });

  it("an unknown lot with our number is not overwritten without explicit approval", async () => {
    const s = await setup("bs-foreign");
    const mine = await readyLot(s.org.admin, s.catalog.id, "ספר שלנו");
    const state = s.mock.read();
    state.sales[0]!.lots.push({ id: 5, itemIndex: "1", mainLangName: "פריט של מישהו אחר", startPrice: "7", imageNames: ["x.jpg"] });
    s.mock.write(state);
    const check = await inspectSale(s.org.admin, s.catalog.id, { saleNumber: "45" });
    expect(check).toMatchObject({ lotsCount: 1, collisions: [{ lotNumber: 1, remoteTitle: "פריט של מישהו אחר" }] });
    await link(s);
    const refused = await sync(s);
    expect(refused.items[0]!.status).toBe("CONFLICT");
    expect(remoteSale(s).lots[0]).toMatchObject({ mainLangName: "פריט של מישהו אחר", imageNames: ["x.jpg"] });
    const run = await sync(s, { approvals: { adoptExisting: [mine.lotId] } });
    expect(run.status).toBe("SUCCEEDED");
    expect(remoteSale(s).lots).toHaveLength(1);
    // the picture that is not ours stays, after ours
    expect(remoteSale(s).lots[0]!.imageNames.at(-1)).toBe("x.jpg");
    expect(remoteSale(s).lots[0]!.imageNames).toHaveLength(3);
  });

  it("after a merge renumbers the catalog, a number still held by a leftover platform lot is not doubled", async () => {
    const s = await fresh("bs-renumber", 3, 2);
    expect((await sync(s)).status).toBe("SUCCEEDED");
    const lots = await db.lot.findMany({ where: { catalogId: s.catalog.id }, orderBy: { lotNumber: "asc" } });
    await mergeLots(s.org.admin, { catalogId: s.catalog.id, lotIds: [lots[0]!.id, lots[1]!.id], keepLotId: lots[0]!.id, keepPrice: true });
    await updateLot(s.org.admin, lots[0]!.id, { title: "שני ספרים", description: "יחד" });
    await setLotApproval(s.org.admin, lots[0]!.id, { approve: true });
    await db.itemDesign.updateMany({ where: { lotId: lots[0]!.id }, data: { plainChosen: true } });
    const overview = await catalogOverview(s.org.admin, s.catalog.id);
    // the light reading (the status line, polled often) says the same about every lot, without reading what each was sent as
    const light = await catalogOverview(s.org.admin, s.catalog.id, { light: true });
    expect(light.counts).toEqual(overview.counts);
    expect(light.lots.map((l) => [l.lotId, l.state, l.syncedAt])).toEqual(overview.lots.map((l) => [l.lotId, l.state, l.syncedAt]));
    // the absorbed lot stays on the platform and is reported; nothing there is deleted
    expect(overview.removed.map((r) => r.number)).toEqual(["2"]);
    const run = await sync(s);
    expect(run.items.map((i) => [i.lotNumber, i.status])).toEqual([[1, "DONE"], [2, "CONFLICT"]]);
    expect(run.items[1]!.error).toContain("תפוס בביטספיריט");
    expect(remoteSale(s).lots.map((l) => l.itemIndex)).toEqual(["1", "2", "3"]);

    // once the person takes the leftover lot out on the platform, the retry goes through
    const state = s.mock.read();
    state.sales[0]!.lots = state.sales[0]!.lots.filter((l) => l.itemIndex !== "2");
    s.mock.write(state);
    expect((await sync(s, { kind: "RETRY" })).status).toBe("SUCCEEDED");
    expect(remoteSale(s).lots.map((l) => l.itemIndex)).toEqual(["1", "2"]);
  });

  it("resetting the simulator releases the catalogs linked to it", async () => {
    const s = await fresh("bs-reset", 1, 2);
    await mockAction(s.org.admin, s.org.house.id, { action: "reset" });
    expect((await catalogOverview(s.org.admin, s.catalog.id)).link).toBeNull();
    await link(s);
    expect((await sync(s)).status).toBe("SUCCEEDED");
  });

  it("an approved book needs no AI analysis; one that is being analysed waits", async () => {
    const s = await fresh("bs-noai", 1, 2);
    const lot = await db.lot.findFirstOrThrow({ where: { catalogId: s.catalog.id } });
    await db.inventoryItem.update({ where: { id: lot.inventoryItemId }, data: { aiStatus: "NOT_RUN", aiCompletedAt: null } });
    const ready = (await catalogOverview(s.org.admin, s.catalog.id)).lots[0]!;
    expect([ready.state, ready.issues.filter((i) => i.blocking)]).toEqual(["READY", []]);
    await db.inventoryItem.update({ where: { id: lot.inventoryItemId }, data: { aiStatus: "RUNNING" } });
    expect((await notReady(s)).issues!.map((i) => i.type)).toEqual(["AI"]);
    await db.inventoryItem.update({ where: { id: lot.inventoryItemId }, data: { aiStatus: "NOT_RUN" } });
    expect((await sync(s)).status).toBe("SUCCEEDED");
  });

  it("a published sale needs approval; a new sale can be created and linked", async () => {
    const s = await setup("bs-sale");
    await readyLot(s.org.admin, s.catalog.id, "ספר");
    await createSale(s.org.admin, s.catalog.id, { name: "מכירה חדשה", number: "99", date: "2027-02-01", time: "19:00" });
    const overview = await catalogOverview(s.org.admin, s.catalog.id);
    expect(overview.link).toMatchObject({ number: "99", name: "מכירה חדשה", currency: "USD", createdHere: true });
    const state = s.mock.read();
    // announced on the portal but the catalog still closed (PENDING): nothing is asked
    state.sales.find((x) => x.number === "99")!.published = true;
    s.mock.write(state);
    expect((await sync(s)).status).toBe("SUCCEEDED");
    // a change waits; then the catalog is published (READY): every change is in front of buyers, so a person confirms
    await setStartingPrice(s.org.admin, (await db.lot.findFirstOrThrow({ where: { catalogId: s.catalog.id } })).id, { price: "77" });
    const open = s.mock.read();
    open.sales.find((x) => x.number === "99")!.state = "READY";
    s.mock.write(open);
    await expect(startSync(s.org.admin, s.catalog.id, {})).rejects.toMatchObject({ details: { code: "PUBLISHED_SALE" } });
    expect((await sync(s, { approvals: { publishedSale: true } })).status).toBe("SUCCEEDED");
  });

  it("a catalog counts as published only when the sale left PENDING; the guard learns it when somebody tries to change a lot", async () => {
    const s = await setup("bs-published");
    const lot = await readyLot(s.org.admin, s.catalog.id, "ספר");
    await createSale(s.org.admin, s.catalog.id, { name: "מכירה לפרסום", number: "98", date: "2027-03-01", time: "19:00" });
    // announced on the portal, catalog still closed (PENDING): nothing is locked, and nothing was sent by the look itself
    const state = s.mock.read();
    const sale = state.sales.find((x) => x.number === "98")!;
    sale.published = true;
    s.mock.write(state);
    await updateLot(s.org.admin, lot.lotId, { description: "תיאור לפני פרסום הקטלוג" });
    expect((await db.catalog.findUniqueOrThrow({ where: { id: s.catalog.id } })).publishedAt).toBeNull();
    // the person presses "Publish catalog" on Bidspirit (state READY): the next attempt to change learns it from the sale
    const later = s.mock.read();
    later.sales.find((x) => x.number === "98")!.state = "READY";
    s.mock.write(later);
    await db.catalog.update({ where: { id: s.catalog.id }, data: { updatedAt: new Date() } });
    const { freshenPublication } = await import("@/server/bidspirit/publication");
    // (the ten-minute memory belongs to the process: the first look of this catalog has just happened above, so call the look itself)
    const { refreshPublication } = await import("@/server/bidspirit/publication");
    await refreshPublication();
    expect((await db.catalog.findUniqueOrThrow({ where: { id: s.catalog.id } })).publishedAt).not.toBeNull();
    await expect(updateLot(s.org.admin, lot.lotId, { description: "אחרי הפרסום" })).rejects.toThrow(/נעולים/);
    await expect(setStartingPrice(s.org.admin, lot.lotId, { price: "50" })).rejects.toThrow(/נעולים/);
    // taken back ("Unpublish catalog"): opens again by the next look
    const back = s.mock.read();
    back.sales.find((x) => x.number === "98")!.state = "PENDING";
    s.mock.write(back);
    await refreshPublication();
    expect((await db.catalog.findUniqueOrThrow({ where: { id: s.catalog.id } })).publishedAt).toBeNull();
    await updateLot(s.org.admin, lot.lotId, { description: "שוב פתוח" });
    expect(typeof freshenPublication).toBe("function");
  });

  it("a real server is read-only by default and credentials never reach the screens", async () => {
    const s = await setup("bs-real");
    const dto = await saveConnection(s.org.admin, s.org.house.id, { mode: "LIVE", baseUrl: "https://otzarot.bidspirit.com", user: "manager@example.test", password: "s3cret-password", token: "bsk_secret_token" });
    expect(JSON.stringify(dto)).not.toContain("s3cret-password");
    expect(JSON.stringify(dto)).not.toContain("bsk_secret_token");
    expect(dto).toMatchObject({ hasPassword: true, hasToken: true, writesEnabled: false });
    // writing is still off until a person turns it on; no live test is needed to sync once it is
    expect(dto.blockers.join(" ")).toContain("כתיבה");
    expect(dto.blockers.join(" ")).not.toContain("לא אומתו");
    const row = (await connectionOfHouse(s.org.house.id))!;
    expect(row.secretsEnc).not.toContain("s3cret");
    await expect(setWrites(s.org.admin, s.org.house.id, { enabled: true, confirm: "wrong" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(saveConnection(s.org.admin, s.org.house.id, { mode: "LIVE", baseUrl: "https://evil.example.com" })).rejects.toMatchObject({ code: "VALIDATION" });
    // another server: the stored credentials do not follow
    const moved = await saveConnection(s.org.admin, s.org.house.id, { mode: "TEST", baseUrl: "https://otzarot-qa.bidspirit.com" });
    expect(moved).toMatchObject({ hasPassword: false, hasToken: false });
  });
});

/** one round of the server's automatic synchronization for a catalog, run to its end */
async function auto(catalogId: string) {
  const sale = await db.externalSale.findFirstOrThrow({ where: { catalogId, unlinkedAt: null }, include: { connection: true, catalog: true } });
  const runId = await autoSyncSale(sale);
  return runId ? drain(runId) : null;
}

async function automatic(tag: string, lots: number) {
  const s = await setup(tag);
  const made = [];
  for (let i = 0; i < lots; i++) made.push(await readyLot(s.org.admin, s.catalog.id, `ספר ${i + 1}`, "100", 1));
  await link(s);
  await setAutoSync(s.org.admin, s.catalog.id, true);
  return { ...s, lots: made };
}

const shown = (s: Setup, id = "227") => remoteSale(s, id).lots.filter((l) => String(l.isHidden) !== "true").map((l) => [String(l.itemIndex), headline(l)]).sort();

describe.skipIf(!hasDb)("bidspirit: a hidden item", () => {
  it("is hidden and shown again in a published catalog, also while the lot waits for something else", async () => {
    const s = await automatic("bs-hidden", 2);
    await auto(s.catalog.id);
    expect(shown(s)).toHaveLength(2);
    await db.catalog.update({ where: { id: s.catalog.id }, data: { publishedAt: new Date() } });
    const state = s.mock.read();
    state.sales.find((x) => String(x.id) === "227")!.state = "READY";
    s.mock.write(state);

    await setLotHidden(s.org.admin, s.lots[0]!.lotId, true);
    const hide = (await auto(s.catalog.id))!;
    expect([hide.status, hide.items.length]).toEqual(["SUCCEEDED", 1]);
    expect(String(remoteLot(s, 1).isHidden)).toBe("true");
    expect(shown(s)).toHaveLength(1);
    expect(await auto(s.catalog.id)).toBeNull();

    // something else holds the lot back: showing it again is not held by that
    await db.inventoryItem.update({ where: { id: s.lots[0]!.itemId }, data: { reviewStatus: "IN_REVIEW" } });
    await setLotHidden(s.org.admin, s.lots[0]!.lotId, false);
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(String(remoteLot(s, 1).isHidden)).toBe("false");
    expect(shown(s)).toHaveLength(2);
  });

  it("a lot hidden before it ever went up goes up hidden", async () => {
    const s = await automatic("bs-hidden-new", 1);
    await setLotHidden(s.org.admin, s.lots[0]!.lotId, true);
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(String(remoteLot(s, 1).isHidden)).toBe("true");
  });
});

describe.skipIf(!hasDb)("bidspirit: automatic synchronization", () => {
  it("ready lots go up one by one; a change goes up by itself; nothing to send means no request at all", async () => {
    const s = await automatic("bs-auto", 2);
    const unpriced = await readyBook(s.org.admin, "ספר בלי מחיר", 1);
    const third = await assignToCatalog(s.org.admin, unpriced.itemId, { catalogId: s.catalog.id });

    const first = (await auto(s.catalog.id))!;
    expect([first.status, first.kind, first.items.length]).toEqual(["SUCCEEDED", "AUTO", 2]);
    expect(remoteSale(s).lots).toHaveLength(2);
    const before = JSON.stringify(s.mock.read().calls);
    expect(await auto(s.catalog.id)).toBeNull();
    expect(JSON.stringify(s.mock.read().calls)).toBe(before);

    await setStartingPrice(s.org.admin, s.lots[0]!.lotId, { price: "250" });
    await setStartingPrice(s.org.admin, third.id, { price: "80" });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(remoteLot(s, 1).startPrice).toBe("250");
    expect(remoteSale(s).lots).toHaveLength(3);
  });

  it("what is on its way shows as being synchronized, with no button, and every item is in the large view", async () => {
    const s = await automatic("bs-auto-shown", 1);
    const waiting = (await catalogOverview(s.org.admin, s.catalog.id)).lots[0]!;
    expect([waiting.state, waiting.canSync]).toEqual(["SYNCING", false]);
    expect(await lotSyncDetail(s.org.admin, s.lots[0]!.lotId)).toMatchObject({ queued: true, view: { state: "SYNCING" } });

    await auto(s.catalog.id);
    expect((await catalogOverview(s.org.admin, s.catalog.id)).lots[0]!.state).toBe("SYNCED");
    expect(remoteLot(s, 1).largeDisplay).toBe("true");

    // without automatic synchronization the button is the way, as before
    await setAutoSync(s.org.admin, s.catalog.id, false);
    await setStartingPrice(s.org.admin, s.lots[0]!.lotId, { price: "210" });
    const manual = (await catalogOverview(s.org.admin, s.catalog.id)).lots[0]!;
    expect([manual.state, manual.canSync]).toEqual(["CHANGED", true]);
  });

  it("a lot moved to another catalog is deleted from the old sale and goes up in the new one", async () => {
    const s = await automatic("bs-auto-move", 3);
    await auto(s.catalog.id);
    const target = await createCatalog(s.org.admin, { auctionHouseId: s.org.house.id, number: `M${Date.now() % 100000}`, name: "קטלוג יעד" });
    const opened = await createSale(s.org.admin, target.id, { name: "מכירת יעד", number: "77", date: "2027-03-01", time: "19:00" });
    expect(opened.autoSync).toBe(true);
    expect(remoteSale(s, opened.externalId).hidden).toBe(false);

    const moved = await moveLotToCatalog(s.org.admin, s.lots[0]!.lotId, target.id);
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    // the item is gone, and the others closed up like in AVOT
    expect(remoteSale(s).lots).toHaveLength(2);
    expect(shown(s)).toEqual([["1", "כותרת: ספר 2"], ["2", "כותרת: ספר 3"]]);
    expect(await auto(s.catalog.id)).toBeNull();

    // the price went with the book, so it goes up in the new sale by itself
    expect((await db.lot.findUniqueOrThrow({ where: { id: moved.id } })).startingPrice?.toFixed(0)).toBe("100");
    expect((await auto(target.id))!.status).toBe("SUCCEEDED");
    expect(shown(s, opened.externalId)).toEqual([["1", "כותרת: ספר 1"]]);
  });

  it("uploaded lots combined into one change over only when the combined lot is approved, all at once", async () => {
    const s = await automatic("bs-auto-merge", 4);
    await auto(s.catalog.id);
    const [a, b, c] = [s.lots[0]!, s.lots[1]!, s.lots[2]!];
    await mergeLots(s.org.admin, { catalogId: s.catalog.id, lotIds: [a.lotId, b.lotId, c.lotId], keepLotId: a.lotId, keepPrice: true });
    await updateLot(s.org.admin, a.lotId, { title: "שלושה ספרים", description: "תיאור משותף לשלושת הספרים" });
    const before = [["1", "כותרת: ספר 1"], ["2", "כותרת: ספר 2"], ["3", "כותרת: ספר 3"], ["4", "כותרת: ספר 4"]];

    // nothing changes there, although AVOT already numbers the fourth book 2
    expect(await auto(s.catalog.id)).toBeNull();
    expect(shown(s)).toEqual(before);
    // other changes still go up, under the number the item has there
    await setStartingPrice(s.org.admin, s.lots[3]!.lotId, { price: "900" });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(shown(s)).toEqual(before);
    expect(remoteLot(s, 4).startPrice).toBe("900");

    await setLotApproval(s.org.admin, a.lotId, { approve: true });
    await db.itemDesign.updateMany({ where: { lotId: a.lotId }, data: { plainChosen: true, status: "READY" } });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(shown(s)).toEqual([["1", "שלושה ספרים"], ["2", "כותרת: ספר 4"]]);
    // the books that went into it are deleted there, not only hidden
    expect(remoteSale(s).lots).toHaveLength(2);
    expect(await auto(s.catalog.id)).toBeNull();

    // taken apart again, they are uploaded anew
    await dissolveLot(s.org.admin, a.lotId);
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(remoteSale(s).lots).toHaveLength(4);
    expect(shown(s).map(([n]) => n)).toEqual(["1", "2", "3", "4"]);
  });

  it("books combined before they ever went up go up as one lot once it has a price and is approved", async () => {
    const s = await setup("bs-auto-unpriced");
    const lots = [];
    for (let i = 1; i <= 3; i++) {
      const book = await readyBook(s.org.admin, `ספר ${i}`, 1);
      lots.push((await assignToCatalog(s.org.admin, book.itemId, { catalogId: s.catalog.id })).id);
    }
    await link(s);
    await setAutoSync(s.org.admin, s.catalog.id, true);
    expect(await auto(s.catalog.id)).toBeNull();
    await mergeLots(s.org.admin, { catalogId: s.catalog.id, lotIds: lots, keepLotId: lots[0]! });
    await updateLot(s.org.admin, lots[0]!, { title: "שלושה ספרים", description: "תיאור משותף לשלושת הספרים" });
    await setStartingPrice(s.org.admin, lots[0]!, { price: "300" });
    // a price alone is not enough: the combined lot is approved in itself
    expect(await auto(s.catalog.id)).toBeNull();
    await setLotApproval(s.org.admin, lots[0]!, { approve: true });
    await db.itemDesign.updateMany({ where: { lotId: lots[0]! }, data: { plainChosen: true, status: "READY" } });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(shown(s)).toEqual([["1", "שלושה ספרים"]]);
    expect(remoteSale(s).lots).toHaveLength(1);
  });

  it("a lot that was taken out of the catalog is deleted from the platform: what is in the catalog is what is there", async () => {
    const s = await automatic("bs-auto-out", 2);
    await auto(s.catalog.id);
    await setLotCommercialStatus(s.org.admin, s.lots[1]!.lotId, { status: "WITHDRAWN" });
    await auto(s.catalog.id);
    expect(remoteSale(s).lots).toHaveLength(1);
    expect(shown(s)).toEqual([["1", "כותרת: ספר 1"]]);
    // and nothing keeps trying: the next round has nothing to do
    expect(await auto(s.catalog.id)).toBeNull();
  });

  it("the first lot dragged to the end renumbers everything with one move, and nothing is refused", async () => {
    const s = await automatic("bs-auto-drag", 6);
    await auto(s.catalog.id);
    const before = shown(s).map(([n]) => n);
    expect(before).toEqual(["1", "2", "3", "4", "5", "6"]);
    await moveLotInCatalog(s.org.admin, s.catalog.id, s.lots[0]!.lotId, 6, 1);
    const run = (await auto(s.catalog.id))!;
    expect(run.status).toBe("SUCCEEDED");
    // the lot that was first is now last, and every number is held by exactly one item
    expect(shown(s)).toEqual([
      ["1", "כותרת: ספר 2"],
      ["2", "כותרת: ספר 3"],
      ["3", "כותרת: ספר 4"],
      ["4", "כותרת: ספר 5"],
      ["5", "כותרת: ספר 6"],
      ["6", "כותרת: ספר 1"],
    ]);
    expect(remoteSale(s).lots).toHaveLength(6);
  });

  it("lots dragged to other places are renumbered and confirmed from one reading of the sale, not lot by lot", async () => {
    const s = await automatic("bs-auto-reorder", 4);
    await auto(s.catalog.id);
    const a = s.lots[0]!.lotId;
    await moveLotInCatalog(s.org.admin, s.catalog.id, a, 4, 1);
    const single = calls(s, "getItemInfoByIndex");
    const saves = calls(s, "saveAuctionLot");
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(shown(s).map(([, name]) => name)).toEqual(["כותרת: ספר 2", "כותרת: ספר 3", "כותרת: ספר 4", "כותרת: ספר 1"]);
    expect([calls(s, "getItemInfoByIndex") - single, calls(s, "saveAuctionLot") - saves]).toEqual([0, 0]);
    expect(await auto(s.catalog.id)).toBeNull();
    // and a later change of a renumbered lot is not taken for one made on the platform
    await setStartingPrice(s.org.admin, a, { price: "555" });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(remoteLot(s, 4).startPrice).toBe("555");
  });

  it("a lot whose approval was withdrawn still moves to its new number (only the number goes, never the unapproved text), so it never holds a number its neighbours need", async () => {
    const s = await automatic("bs-held-move", 4);
    await auto(s.catalog.id);
    const wasText = String(remoteLot(s, 2).mainLangDesc);
    // book 2 is back in review with new text; then the first lot is dragged to the end: every number shifts, book 2's too
    await updateLot(s.org.admin, s.lots[1]!.lotId, { description: "טקסט חדש שלא אושר" });
    await db.inventoryItem.update({ where: { id: s.lots[1]!.itemId }, data: { reviewStatus: "IN_REVIEW" } });
    await moveLotInCatalog(s.org.admin, s.catalog.id, s.lots[0]!.lotId, 4, 1);
    const run = (await auto(s.catalog.id))!;
    expect(run.status).toBe("SUCCEEDED");
    // every number is held by one item and the order is AVOT's; the held lot sits at its new number
    expect(shown(s).map(([n, name]) => `${n}:${name}`)).toEqual(["1:כותרת: ספר 2", "2:כותרת: ספר 3", "3:כותרת: ספר 4", "4:כותרת: ספר 1"]);
    // ...and still carries the last approved text
    expect(String(remoteLot(s, 1).mainLangDesc)).toBe(wasText);
    // it is still waiting for its approval: nothing more goes, and nothing keeps trying
    expect(await auto(s.catalog.id)).toBeNull();
    // approving it sends its text
    await db.inventoryItem.update({ where: { id: s.lots[1]!.itemId }, data: { reviewStatus: "APPROVED" } });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(String(remoteLot(s, 1).mainLangDesc)).toContain("טקסט חדש שלא אושר");
  });

  it("a lot whose number the platform shifted by itself is no conflict: the number is AVOT's, and the lots take their numbers in the order the free numbers allow", async () => {
    const s = await automatic("bs-shifted", 4);
    await auto(s.catalog.id);
    // the platform moved lots 2 and 3 away (a move passed them): their numbers 2 and 3 are empty there, 6 and 7 are held
    const state = s.mock.read();
    const sale = state.sales.find((x) => String(x.id) === "227")!;
    sale.lots.find((l) => String(l.itemIndex) === "2")!.itemIndex = "6";
    sale.lots.find((l) => String(l.itemIndex) === "3")!.itemIndex = "7";
    s.mock.write(state);
    await setStartingPrice(s.org.admin, s.lots[1]!.lotId, { price: "260" });
    await setStartingPrice(s.org.admin, s.lots[2]!.lotId, { price: "270" });
    // a person presses "sync all changes": no approval to replace anything
    const run = await sync(s, { kind: "CHANGES" });
    expect(run.items.map((i) => i.status)).not.toContain("CONFLICT");
    expect(run.status).toBe("SUCCEEDED");
    expect(shown(s).map(([n, name]) => `${n}:${name}`)).toEqual(["1:כותרת: ספר 1", "2:כותרת: ספר 2", "3:כותרת: ספר 3", "4:כותרת: ספר 4"]);
    expect(remoteLot(s, 2).startPrice).toBe("260");
    expect(remoteLot(s, 3).startPrice).toBe("270");
  });

  it("lots that swap numbers among themselves with other lots between them are put right (one steps out to a parking number): nothing is refused and nothing is doubled", async () => {
    const s = await automatic("bs-cycle", 6);
    await auto(s.catalog.id);
    // on the platform lots 2 and 5 hold each other's numbers (lots 3 and 4 sit between them, untouched)
    const state = s.mock.read();
    const sale = state.sales.find((x) => String(x.id) === "227")!;
    sale.lots.find((l) => String(l.itemIndex) === "2")!.itemIndex = "5x";
    sale.lots.find((l) => String(l.itemIndex) === "5")!.itemIndex = "2";
    sale.lots.find((l) => String(l.itemIndex) === "5x")!.itemIndex = "5";
    s.mock.write(state);
    await setStartingPrice(s.org.admin, s.lots[1]!.lotId, { price: "260" });
    await setStartingPrice(s.org.admin, s.lots[4]!.lotId, { price: "290" });
    const run = await sync(s, { kind: "CHANGES" });
    expect(run.items.map((i) => i.status)).not.toContain("FAILED");
    expect(run.status).toBe("SUCCEEDED");
    expect(shown(s).map(([n, name]) => `${n}:${name}`)).toEqual(["1:כותרת: ספר 1", "2:כותרת: ספר 2", "3:כותרת: ספר 3", "4:כותרת: ספר 4", "5:כותרת: ספר 5", "6:כותרת: ספר 6"]);
    expect(remoteLot(s, 2).startPrice).toBe("260");
    expect(remoteLot(s, 5).startPrice).toBe("290");
    expect(remoteSale(s).lots).toHaveLength(6);
  });

  it("after one lot is edited the automatic look reads that lot alone, not the catalog", async () => {
    const s = await automatic("bs-narrow", 4);
    await auto(s.catalog.id);
    await auto(s.catalog.id);

    const reads = vi.spyOn(source, "loadCatalogLots");
    expect(await auto(s.catalog.id)).toBeNull();
    expect(reads, "nothing changed: no lot is read").not.toHaveBeenCalled();

    await setStartingPrice(s.org.admin, s.lots[1]!.lotId, { price: "250" });
    const run = (await auto(s.catalog.id))!;
    expect(run.status).toBe("SUCCEEDED");
    expect(run.items).toHaveLength(1);
    expect(reads).toHaveBeenCalled();
    for (const call of reads.mock.calls) expect(call[3], "only the edited lot is ever asked for").toEqual([s.lots[1]!.lotId]);
    reads.mockRestore();
  });

  it("the status line is worked out only for a lot whose stamp changed, and every kind of edit changes the stamp", async () => {
    const s = await automatic("bs-stamp", 4);
    await auto(s.catalog.id);
    const sale = await db.externalSale.findFirstOrThrow({ where: { catalogId: s.catalog.id, unlinkedAt: null }, include: { connection: true } });
    const look = () => lightLots(sale.connection, sale, s.org.admin.organizationId, s.catalog.id);
    const first = await look();
    expect(first.worked).toBe(4);
    expect(first.lots.map((l) => l.title)).toEqual(["כותרת: ספר 1", "כותרת: ספר 2", "כותרת: ספר 3", "כותרת: ספר 4"]);
    // nothing changed: nothing is worked out
    expect((await look()).worked).toBe(0);
    const edits: [string, () => Promise<unknown>][] = [
      ["price", () => setStartingPrice(s.org.admin, s.lots[1]!.lotId, { price: "321" })],
      ["a photo deleted", () => db.photoAsset.updateMany({ where: { inventoryItemId: s.lots[1]!.itemId }, data: { deletedAt: new Date() } })],
      ["the book's own text", () => db.inventoryItem.update({ where: { id: s.lots[1]!.itemId }, data: { catalogDescription: "תיאור חדש לגמרי" } })],
    ];
    for (const [what, edit] of edits) {
      const before = await lotStamps(s.org.admin.organizationId, s.catalog.id);
      await edit();
      const after = await lotStamps(s.org.admin.organizationId, s.catalog.id);
      expect(after.get(s.lots[1]!.lotId), `${what}: the stamp of the lot changed`).not.toBe(before.get(s.lots[1]!.lotId));
      expect(after.get(s.lots[0]!.lotId), `${what}: the stamp of another lot did not`).toBe(before.get(s.lots[0]!.lotId));
      // only that lot is worked out again
      expect((await look()).worked, what).toBe(1);
      expect((await look()).worked, `${what}: and then it is saved`).toBe(0);
    }
    // what the status line says is the same as the full reading
    const light = await catalogOverview(s.org.admin, s.catalog.id, { light: true });
    const full = await catalogOverview(s.org.admin, s.catalog.id);
    expect(light.counts).toEqual(full.counts);
    expect(light.lots.map((l) => [l.lotId, l.state])).toEqual(full.lots.map((l) => [l.lotId, l.state]));
  });

  it("a lot that stands at its number on the platform and has nothing else new is confirmed from the one reading, whatever its record said", async () => {
    const s = await automatic("bs-auto-settle-same", 4);
    await auto(s.catalog.id);
    await moveLotInCatalog(s.org.admin, s.catalog.id, s.lots[0]!.lotId, 4, 1);
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    // the record of every lot is made to look out of date, although the platform and the lots are as they should be
    await db.externalLot.updateMany({ where: { sale: { catalogId: s.catalog.id } }, data: { syncedHash: "stale" } });
    const single = calls(s, "getItemInfoByIndex");
    const saves = calls(s, "saveAuctionLot");
    const run = (await auto(s.catalog.id))!;
    expect(run.status).toBe("SUCCEEDED");
    expect([calls(s, "getItemInfoByIndex") - single, calls(s, "saveAuctionLot") - saves]).toEqual([0, 0]);
    expect(await auto(s.catalog.id)).toBeNull();
  });

  it("a book marked not sold on its way to another catalog, before the sale, is deleted all the same", async () => {
    const s = await automatic("bs-auto-moved-unsold", 2);
    await auto(s.catalog.id);
    const target = await createCatalog(s.org.admin, { auctionHouseId: s.org.house.id, number: `U${Date.now() % 100000}`, name: "קטלוג יעד" });
    await assignToCatalog(s.org.admin, s.lots[0]!.itemId, { catalogId: target.id, replaceActive: true, endOutcome: "UNSOLD" });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(remoteSale(s).lots.map(headline)).toEqual(["כותרת: ספר 2"]);
    expect(await auto(s.catalog.id)).toBeNull();
  });

  it("a sold or unsold lot is the result of the sale and stays as it is", async () => {
    const s = await automatic("bs-auto-sold", 2);
    await auto(s.catalog.id);
    await setLotCommercialStatus(s.org.admin, s.lots[0]!.lotId, { status: "UNSOLD" });
    await auto(s.catalog.id);
    expect(shown(s).map(([n]) => n)).toEqual(["1", "2"]);
  });

  it("waits for the verification code and continues by itself; a refused lot is not retried in a loop", async () => {
    const s = await automatic("bs-auto-mfa", 1);
    fault(s, "saveAuctionLot", "mfa");
    expect((await auto(s.catalog.id))!.status).toBe("NEEDS_ATTENTION");
    expect(await auto(s.catalog.id)).toBeNull();
    await submitMfa(s.org.admin, s.org.house.id, { code: MOCK_MFA_CODE, via: "totp" });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");

    await setStartingPrice(s.org.admin, s.lots[0]!.lotId, { price: "300" });
    fault(s, "saveAuctionLot", "reject");
    expect((await auto(s.catalog.id))!.status).toBe("FAILED");
    expect(await auto(s.catalog.id)).toBeNull();
    // a new version of the lot is tried at once
    await setStartingPrice(s.org.admin, s.lots[0]!.lotId, { price: "301" });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
  });
});

describe.skipIf(!hasDb)("bidspirit: consignors and sellers", () => {
  it("a person chooses the seller; the items carry it, and a change of consignor follows", async () => {
    const s = await setup("bs-seller");
    const house = s.org.house.id;
    const consignor = await consignorOf(s.org.admin);
    const lot = await readyLot(s.org.admin, s.catalog.id, "ספר עם מפקיד", "100", 1);
    await link(s);
    await setAutoSync(s.org.admin, s.catalog.id, true);

    // not linked: the lot is not ready, by itself or by hand, and says where to fix it
    await sellerAction(s.org.admin, consignor, { action: "unlink", houseId: house });
    expect(await auto(s.catalog.id)).toBeNull();
    const overview = await catalogOverview(s.org.admin, s.catalog.id);
    expect(overview.lots[0]!.issues).toMatchObject([{ type: "CONSIGNOR", blocking: true, href: `/consignors/${consignor}` }]);
    expect(await startSync(s.org.admin, s.catalog.id, {})).toMatchObject({ runId: null, skipped: [{ type: "CONSIGNOR" }] });
    expect(remoteSale(s).lots).toHaveLength(0);

    expect((await houseSellers(s.org.admin, house)).map((x) => x.id)).toEqual(["900"]);
    await expect(sellerAction(s.org.admin, consignor, { action: "link", houseId: house, sellerId: "1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await sellerAction(s.org.admin, consignor, { action: "link", houseId: house, sellerId: "900" });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(remoteLot(s, 1).sellerId).toBe(900);
    expect(await auto(s.catalog.id)).toBeNull();

    // another consignor, opened in Bidspirit from here
    const other = (await createConsignor(s.org.admin, { name: "משה כהן" })).id;
    await sellerAction(s.org.admin, other, { action: "create", houseId: house, firstName: "משה", lastName: "כהן", phone: "", email: "", notes: "", vatRule: "EXEMPTED_FROM_VAT" });
    const opened = (await consignorSellers(s.org.admin, other)).houses[0]!.link!;
    expect(opened).toMatchObject({ name: "משה כהן", createdHere: true });
    await expect(sellerAction(s.org.admin, other, { action: "create", houseId: house, firstName: "משה", lastName: "כהן", phone: "", email: "", notes: "", vatRule: "EXEMPTED_FROM_VAT" })).rejects.toMatchObject({ code: "CONFLICT" });
    const savesBefore = calls(s, "saveAuctionLot") + calls(s, "uploadFile") + calls(s, "addToLot");
    const sellerBefore = calls(s, "bulkUpdateSeller");
    await updateItem(s.org.admin, lot.itemId, { consignorId: other });
    await approve(s.org.admin, lot.itemId);
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(String(remoteLot(s, 1).sellerId)).toBe(opened.sellerId);
    // only the seller request: the lot is not saved again and no picture is touched
    expect(calls(s, "bulkUpdateSeller")).toBe(sellerBefore + 1);
    expect(calls(s, "saveAuctionLot") + calls(s, "uploadFile") + calls(s, "addToLot")).toBe(savesBefore);
    expect(remoteSale(s).lots).toHaveLength(1);
  });

  it("a link can be replaced by another seller, or cancelled", async () => {
    const s = await setup("bs-seller-change");
    const house = s.org.house.id;
    const consignor = await consignorOf(s.org.admin);
    const state = s.mock.read();
    state.sellers!.push({ id: 901, firstName: "מוכר", lastName: "אחר", email: "", phone: "" });
    s.mock.write(state);
    await sellerAction(s.org.admin, consignor, { action: "link", houseId: house, sellerId: "901" });
    expect((await sellerLinks(s.org.admin, [consignor]))![consignor]).toMatchObject({ linked: [{ houseId: house, name: "מוכר אחר" }], missing: false });
    await sellerAction(s.org.admin, consignor, { action: "unlink", houseId: house });
    expect((await sellerLinks(s.org.admin, [consignor]))![consignor]).toMatchObject({ linked: [], missing: true });
  });

  it("only a system administrator sees or sets the seller", async () => {
    const s = await setup("bs-seller-perm");
    const consignor = await consignorOf(s.org.admin);
    expect((await consignorSellers(s.org.editor, consignor)).houses).toEqual([]);
    await expect(houseSellers(s.org.editor, s.org.house.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(sellerAction(s.org.editor, consignor, { action: "link", houseId: s.org.house.id, sellerId: "900" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe.skipIf(!hasDb)("bidspirit: a cover that waits for a fix", () => {
  it("goes up as it looks, is flagged, and every change of it follows", async () => {
    const s = await setup("bs-cover-flagged");
    const lot = await readyLot(s.org.admin, s.catalog.id, "ספר עם שער", "100", 2);
    const key = (name: string) => `it/bidspirit/${randomUUID()}-${name}.jpg`;
    const picture = async (name: string, shade: number) => {
      const k = key(name);
      await storage().putBuffer(k, await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: shade, g: 40, b: 40 } } }).jpeg().toBuffer(), "image/jpeg");
      return k;
    };
    // a preview is drawn with its wide twin (the large display of every lot shows that one)
    const withWide = async (name: string, shade: number) => {
      const k = await picture(name, shade);
      await storage().putBuffer(widePreviewKey(k), await sharp({ create: { width: 300, height: 110, channels: 3, background: { r: shade, g: 90, b: 40 } } }).jpeg().toBuffer(), "image/jpeg");
      return k;
    };
    const first = await withWide(`preview-${Date.now()}`, 10);
    // an ordinary lot is the book itself: its cover is the book's design
    await db.itemDesign.deleteMany({ where: { inventoryItemId: lot.itemId } });
    const design = await db.itemDesign.create({
      data: { organizationId: s.org.org.id, inventoryItemId: lot.itemId, lotId: null, plan: { family: "split" }, planSource: "AI", status: "BLOCKED", error: "שנים סותרות", previewKey: first },
    });
    await link(s);
    await setAutoSync(s.org.admin, s.catalog.id, true);
    const view = (await catalogOverview(s.org.admin, s.catalog.id)).lots[0]!;
    expect(view.issues.filter((i) => i.type === "COVER")).toMatchObject([{ blocking: false }]);
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    const names = [...remoteLot(s, 1).imageNames];
    expect(names).toHaveLength(3);

    // the design is changed: its new picture replaces the one on the platform
    await db.itemDesign.update({ where: { id: design.id }, data: { previewKey: await withWide(`preview-${Date.now() + 1}`, 200) } });
    expect((await auto(s.catalog.id))!.status).toBe("SUCCEEDED");
    expect(remoteLot(s, 1).imageNames).toHaveLength(3);
    expect(remoteLot(s, 1).imageNames[0]).not.toBe(names[0]);
    expect(remoteLot(s, 1).imageNames.slice(1)).toEqual(names.slice(1));

    // on a large display (every lot) the ordinary picture of an edited design is never sent: the wide one of that state, or nothing new
    const now = await db.itemDesign.findUniqueOrThrow({ where: { id: design.id } });
    const firstCover = async (largeDisplay: boolean) => (await loadCatalogLots(s.org.org.id, s.catalog.id, { pictures: "catalog", includeCover: true, largeDisplay }, [lot.lotId]))[0]!.source.images.find((i) => i.kind === "cover")?.storageKey ?? null;
    expect(await firstCover(false)).toBe(now.previewKey);
    expect(await firstCover(true)).toBe(widePreviewKey(now.previewKey!));
    await storage().delete(widePreviewKey(now.previewKey!));
    expect(await firstCover(true)).toBeNull(); // no wide picture of this state: nothing new is sent, never the ordinary one
  });
});

describe.skipIf(!hasDb)("bidspirit: tags", () => {
  it("the analysis keeps its tags on the book, and a person's choice is never overwritten by the AI", async () => {
    const s = await setup("bs-tags-analysis");
    const { item } = await createItem(s.org.admin, { title: "ספר נותח", consignorId: await consignorOf(s.org.admin), opId: randomUUID() });
    const outputs = { schema: 2 as const, composed: true, highlight: null, categories: null, bidspiritTags: ["judaica_books", "judaica_hagadot"], estimate: null, comparables: [], gallery: null, crops: [], cropChoices: [], images: [], findings: [], design: null, partial: [], droppedRegions: [] };
    const apply = () => applyOutputs({ organizationId: s.org.org.id, itemId: item.id, runId: randomUUID(), outputs, sources: {}, settings: PIPELINE_DEFAULTS, imagesFingerprint: null, userId: null });
    const stored = async () => (await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).bidspiritTags;
    await apply();
    expect(await stored()).toEqual(["judaica_books", "judaica_hagadot"]);
    await setItemTags(s.org.admin, item.id, { tags: ["judaica_letters"] });
    await apply();
    expect(await stored()).toEqual(["judaica_letters"]);
  });

  it("approving a book that has no tags chooses them once", async () => {
    const s = await setup("bs-tags-approval");
    const { item } = await createItem(s.org.admin, { title: "ספר ממתין", consignorId: await consignorOf(s.org.admin), catalogHeadline: "כותרת", catalogDescription: "תיאור", opId: randomUUID() });
    await db.inventoryItem.update({ where: { id: item.id }, data: { reviewStatus: "APPROVED" } });
    const asked = tagModel.requests.length;
    await finalizeItem(s.org.org.id, item.id, null);
    await finalizeItem(s.org.org.id, item.id, null);
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).bidspiritTags).toEqual(["judaica_books", "judaica_kabala"]);
    expect(tagModel.requests.slice(asked).filter((r) => r.schemaName === "bidspirit_tags")).toHaveLength(1);
  });

  it("an item without a tag gets the AI's choice from the platform's list; a chosen tag is never replaced", async () => {
    const s = await automatic("bs-tags", 1);
    await auto(s.catalog.id);
    expect(remoteLot(s, 1).tags).toBe("judaica_books,judaica_kabala");
    expect(tagModel.requests.at(-1)!.userText).toContain("ספר 1");
    // kept on the book, and the lot is not left looking changed
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: s.lots[0]!.itemId } })).bidspiritTags).toEqual(["judaica_books", "judaica_kabala"]);
    expect(await auto(s.catalog.id)).toBeNull();

    // a person chose other tags on the platform: a later update leaves them
    const state = s.mock.read();
    state.sales[0]!.lots[0]!.tags = "judaica_letters";
    s.mock.write(state);
    const asked = tagModel.requests.length;
    await setStartingPrice(s.org.admin, s.lots[0]!.lotId, { price: "140" });
    await auto(s.catalog.id);
    expect(remoteLot(s, 1).tags).toBe("judaica_letters");
    expect(tagModel.requests.length).toBe(asked);

    // a person's choice in AVOT replaces what is on the platform
    await setItemTags(s.org.admin, s.lots[0]!.itemId, { tags: ["judaica_hagadot"] });
    await auto(s.catalog.id);
    expect(remoteLot(s, 1).tags).toBe("judaica_hagadot");

    // names of ours that were written there by mistake are replaced, also when a real tag sits next to them
    await setItemTags(s.org.admin, s.lots[0]!.itemId, { tags: [] });
    const again = s.mock.read();
    again.sales[0]!.lots[0]!.tags = "כתבי יד,judaica_books";
    s.mock.write(again);
    await setStartingPrice(s.org.admin, s.lots[0]!.lotId, { price: "141" });
    await auto(s.catalog.id);
    expect(remoteLot(s, 1).tags).toBe("judaica_books,judaica_kabala");
  });
});

describe.skipIf(!hasDb)("bidspirit: the live smoke test (rehearsed against the simulator)", () => {
  it("reads only by default; the write steps create, reorder, update, resume without duplicates and remove", async () => {
    const s = await setup("bs-smoke");
    const read = await runSmoke({ connection: s.connection, saleId: "227" });
    expect(read.steps.filter((x) => x.ok === false)).toEqual([]);
    expect(remoteSale(s).lots).toHaveLength(0);

    const refused = await runSmoke({ connection: s.connection, saleId: "227", write: true, confirm: "1" });
    expect(refused.steps.find((x) => x.ok === false)!.step).toBe("אישור לכתיבה");
    expect(remoteSale(s).lots).toHaveLength(0);

    const full = await runSmoke({ connection: s.connection, saleId: "227", write: true, confirm: "227", removeImage: true, tags: true, createSale: true, seller: "900", createSeller: true });
    expect(full.steps.filter((x) => x.ok === false)).toEqual([]);
    // the trial deletes its own test lots at the end
    expect(remoteSale(s).lots).toHaveLength(0);
    expect(full.verified).toEqual(expect.arrayContaining(["createLot", "updateLot", "uploadImage", "attachImage", "orderImages", "removeImage", "createSale", "setTags", "hideLot", "deleteLot", "listSellers", "createSeller", "setSeller"]));
    const md = reportMarkdown(full);
    expect(md).toContain("אינה מהווה אימות");
    expect(md).not.toContain("mock-token");
    // the simulator never marks anything as verified for a real server
    expect((await connectionOfHouse(s.org.house.id))!.verified).toEqual({});
  });
});
