import { db } from "@/server/db";
import type { DevicePrincipal, UserPrincipal } from "@/server/auth/principal";
import { createPairingCode, pairDevice } from "@/server/services/devices";
import { createConsignor } from "@/server/services/consignors";
import { createItem, type ItemInput } from "@/server/services/inventory";
import { assignToCatalog } from "@/server/services/assignments";
import { API_VERSION } from "@avot/shared";
import { randomUUID } from "node:crypto";

export const hasDb = !!process.env.IT_DATABASE_URL;

/** A throw-away organization with an admin, an editor, a photographer and a warehouse user. */
export async function makeOrg(tag: string) {
  const org = await db.organization.create({ data: { name: `IT ${tag}`, slug: `it-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}` } });
  const mk = async (role: "ADMIN" | "EDITOR" | "PHOTOGRAPHER" | "WAREHOUSE" | "VIEWER") => {
    const u = await db.user.create({ data: { organizationId: org.id, email: `${role.toLowerCase()}-${org.slug}@example.test`, name: role, role } });
    return { kind: "user", userId: u.id, organizationId: org.id, role, name: role, email: u.email, houseIds: null, extraPermissions: [] } as unknown as UserPrincipal;
  };
  const house = await db.auctionHouse.create({ data: { organizationId: org.id, slug: "avot", name: "אבות" } });
  const house2 = await db.auctionHouse.create({ data: { organizationId: org.id, slug: "tavin", name: "טבין", sortOrder: 1 } });
  return { org, house, house2, admin: await mk("ADMIN"), editor: await mk("EDITOR"), photographer: await mk("PHOTOGRAPHER"), warehouse: await mk("WAREHOUSE"), viewer: await mk("VIEWER") };
}

/** Pairs a device of the given kind the way the real agent does. */
export async function pairAgent(admin: UserPrincipal, kind: "CAPTURE" | "PRINT", name = "agent"): Promise<DevicePrincipal> {
  const { code } = await createPairingCode(admin, name, undefined, kind);
  const paired = await pairDevice({ code, name, machineName: "IT-PC", agentVersion: "0.0.0-it", apiVersion: API_VERSION });
  return { kind: "device", deviceId: paired.deviceId, organizationId: paired.organizationId, deviceName: paired.name };
}

const consignors = new Map<string, Promise<string>>();
/** One shared consignor per test organization: every book needs one now. */
export function consignorOf(p: UserPrincipal): Promise<string> {
  let c = consignors.get(p.organizationId);
  if (!c) {
    c = createConsignor(p, { name: "מפקיד בדיקות" }).then(async (x) => {
      // an ordinary consignor has an agreement: without a commission a lot may not be uploaded for the first time
      await db.consignorAgreement.create({ data: { consignorId: x.id, organizationId: p.organizationId, defaultRate: 25, version: 1 } });
      return x.id;
    });
    consignors.set(p.organizationId, c);
  }
  return c;
}

/** createItem for tests that are not about consignors: receives the book with the organization's test consignor. */
export async function createBook(p: UserPrincipal, input: ItemInput) {
  return createItem(p, { consignorId: await consignorOf(p), ...input });
}

let photoSeq = 0;
/** A live photo with its main file uploaded and verified: what "photography is complete" needs besides the status. */
export async function addVerifiedPhoto(organizationId: string, itemId: string, over: { uploadStatus?: "PENDING" | "VERIFIED" | "FAILED"; imageState?: "NONE" | "QUEUED" | "PREVIEW_READY" | "DONE" } = {}) {
  const n = ++photoSeq;
  const asset = await db.photoAsset.create({
    data: {
      organizationId,
      inventoryItemId: itemId,
      category: "COVER",
      captureId: randomUUID(),
      source: "IMPORT",
      sequence: n,
      sortOrder: n,
      capturedAt: new Date(),
      imageState: over.imageState ?? "NONE",
      files: { create: [{ role: "PRIMARY", originalFilename: `it-${n}.jpg`, mimeType: "image/jpeg", extension: "jpg", sizeBytes: BigInt(10), sha256: "a".repeat(64), storageKey: `it/${randomUUID()}.jpg`, uploadStatus: over.uploadStatus ?? "VERIFIED", verifiedAt: (over.uploadStatus ?? "VERIFIED") === "VERIFIED" ? new Date() : null }] },
    },
  });
  await db.inventoryItem.update({ where: { id: itemId }, data: { photoCount: { increment: 1 } } });
  return asset;
}

/** Marks a book's photography complete the way the system now checks it: status COMPLETED + one valid photo. */
export async function completePhotography(organizationId: string, itemId: string) {
  await addVerifiedPhoto(organizationId, itemId);
  await db.inventoryItem.update({ where: { id: itemId }, data: { photoStatus: "COMPLETED", photoCompletedAt: new Date() } });
}

/**
 * A book whose photography is finished (status COMPLETED and a valid verified photo): the state an AI analysis, a final
 * approval and an assignment to a catalog require. Specs about those use this; the rule itself has its own spec (workspace-upgrade.it.ts).
 */
export async function createPhotographedBook(p: UserPrincipal, input: ItemInput) {
  const r = await createBook(p, input);
  await completePhotography(p.organizationId, r.item.id);
  return { ...r, item: { ...r.item, photoStatus: "COMPLETED" as const } };
}

/** createItem for specs that go on to assign / approve the book: photography is complete (status + a verified photo) from the start. */
export async function createReadyItem(p: UserPrincipal, input: ItemInput) {
  const r = await createItem(p, input);
  await completePhotography(p.organizationId, r.item.id);
  return { ...r, item: { ...r.item, photoStatus: "COMPLETED" as const } };
}

/**
 * For specs that go on to photograph the books themselves after assigning them: removes the stand-in photo and puts the
 * photography back to "not started" (through the service, so the lots mirror it).
 */
export async function releaseStandInPhoto(p: UserPrincipal, itemId: string) {
  await db.photoAsset.deleteMany({ where: { inventoryItemId: itemId, files: { some: { originalFilename: { startsWith: "it-" } } } } });
  await db.inventoryItem.update({ where: { id: itemId }, data: { photoCount: 0 } });
  const { setItemPhotoStatus } = await import("@/server/services/inventory");
  await setItemPhotoStatus(p, itemId, "NOT_STARTED");
}

/** For specs that photograph the book themselves: removes the stand-in photo only (the status stays COMPLETED). */
export async function dropStandInPhoto(itemId: string) {
  const gone = await db.photoAsset.deleteMany({ where: { inventoryItemId: itemId, files: { some: { originalFilename: { startsWith: "it-" } } } } });
  if (gone.count) await db.inventoryItem.update({ where: { id: itemId }, data: { photoCount: { decrement: gone.count } } });
}

/**
 * A book in a catalog, the only way there is now: received in the inventory, photographed (complete), then assigned. (Creating a
 * book straight inside a catalog is closed: createLot / importLots refuse.) Returns the lot, like createLot used to.
 */
export async function createLotReady(
  p: UserPrincipal,
  catalogId: string,
  input: { title: string; subtitle?: string | null; author?: string | null; printYear?: string | null; printPlace?: string | null; internalNotes?: string | null; consignorId?: string; shortDescription?: string | null; description?: string | null; textFormat?: Parameters<typeof assignToCatalog>[2]["textFormat"]; lotNumber?: number; opId?: string },
) {
  const { item } = await createReadyItem(p, { title: input.title, subtitle: input.subtitle, author: input.author, printYear: input.printYear, printPlace: input.printPlace, internalNotes: input.internalNotes, consignorId: input.consignorId ?? (await consignorOf(p)), opId: input.opId });
  return assignToCatalog(p, item.id, { catalogId, title: input.title, shortDescription: input.shortDescription, description: input.description, textFormat: input.textFormat, lotNumber: input.lotNumber });
}
