import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { db } from "../db";
import { AppError, forbidden, notFound } from "../errors";
import type { UserPrincipal } from "../auth/principal";
import { canUser } from "../auth/permissions";
import { storage } from "../storage";
import { financeEvents } from "./core";

/*
 * Private files of a consignor: signed agreements (with their earlier versions) and proofs of payment. The storage key
 * is never handed out - a file is read only through the API, with the permission of its kind.
 */

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export type DocumentKind = "AGREEMENT" | "PAYMENT";

/** by the bytes, not by what the browser says the file is */
function sniff(b: Buffer): { mime: string; ext: string } | null {
  if (b.subarray(0, 5).toString("latin1") === "%PDF-") return { mime: "application/pdf", ext: "pdf" };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: "image/png", ext: "png" };
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return { mime: "image/webp", ext: "webp" };
  return null;
}

const mayWrite = (u: UserPrincipal, kind: DocumentKind) => canUser(u, kind === "AGREEMENT" ? "agreement.manage" : "settlement.pay");
const mayRead = (u: UserPrincipal, kind: string) => (kind === "AGREEMENT" ? canUser(u, "agreement.manage") : canUser(u, "settlement.view"));

async function consignorOf(user: UserPrincipal, consignorId: string) {
  const c = await db.consignor.findFirst({ where: { id: consignorId, organizationId: user.organizationId }, select: { id: true } });
  if (!c) throw notFound("המפקיד");
}

export interface DocumentInput {
  kind: DocumentKind;
  title: string;
  agreementDate?: string | null;
  notes?: string | null;
  replacesId?: string | null;
  fileName: string;
  bytes: Buffer;
}

export async function addDocument(user: UserPrincipal, consignorId: string, input: DocumentInput) {
  if (!mayWrite(user, input.kind)) throw forbidden();
  await consignorOf(user, consignorId);
  const title = input.title.trim().slice(0, 200);
  if (!title) throw new AppError("VALIDATION", "יש לתת למסמך כותרת");
  if (!input.bytes.length) throw new AppError("VALIDATION", "הקובץ ריק");
  if (input.bytes.length > MAX_DOCUMENT_BYTES) throw new AppError("PAYLOAD_TOO_LARGE", "הקובץ גדול מ-20MB");
  const type = sniff(input.bytes);
  if (!type) throw new AppError("VALIDATION", "אפשר להעלות PDF או תמונה (JPG, PNG, WEBP)");
  const date = input.agreementDate && /^\d{4}-\d{2}-\d{2}$/.test(input.agreementDate) ? new Date(input.agreementDate) : null;
  if (input.replacesId && !(await db.consignorDocument.findFirst({ where: { id: input.replacesId, consignorId, kind: input.kind } }))) throw notFound("המסמך הקודם");
  const id = randomUUID();
  const storageKey = `orgs/${user.organizationId}/consignor-documents/${id}.${type.ext}`;
  await storage().putBuffer(storageKey, input.bytes, type.mime);
  const doc = await db.consignorDocument.create({
    data: {
      id,
      organizationId: user.organizationId,
      consignorId,
      kind: input.kind,
      title,
      agreementDate: date,
      notes: input.notes?.trim().slice(0, 2000) || null,
      fileName: input.fileName.slice(-200) || `document.${type.ext}`,
      mimeType: type.mime,
      sizeBytes: input.bytes.length,
      sha256: createHash("sha256").update(input.bytes).digest("hex"),
      storageKey,
      replacesId: input.replacesId ?? null,
      uploadedById: user.userId,
    },
  });
  await financeEvents(db, user, [{ action: input.kind === "AGREEMENT" ? "agreement.document_added" : "payment.document_added", consignorId, after: { documentId: doc.id, title, replaces: input.replacesId ?? null } }]);
  return { id: doc.id };
}

export async function listDocuments(user: UserPrincipal, consignorId: string) {
  if (!canUser(user, "agreement.manage")) throw forbidden();
  await consignorOf(user, consignorId);
  const docs = await db.consignorDocument.findMany({ where: { consignorId, kind: "AGREEMENT", organizationId: user.organizationId }, orderBy: { createdAt: "desc" } });
  const users = await db.user.findMany({ where: { id: { in: docs.flatMap((d) => (d.uploadedById ? [d.uploadedById] : [])) } }, select: { id: true, name: true } });
  const replaced = new Set(docs.flatMap((d) => (d.replacesId ? [d.replacesId] : [])));
  return docs.map((d) => ({
    id: d.id,
    title: d.title,
    agreementDate: d.agreementDate?.toISOString().slice(0, 10) ?? null,
    notes: d.notes,
    fileName: d.fileName,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    replaced: replaced.has(d.id),
    uploadedBy: users.find((u) => u.id === d.uploadedById)?.name ?? null,
    createdAt: d.createdAt.toISOString(),
  }));
}
export type DocumentRow = Awaited<ReturnType<typeof listDocuments>>[number];

export async function readDocument(user: UserPrincipal, documentId: string) {
  const doc = await db.consignorDocument.findFirst({ where: { id: documentId, organizationId: user.organizationId } });
  if (!doc) throw notFound("המסמך");
  if (!mayRead(user, doc.kind)) throw forbidden();
  // a proof of payment belongs to the auction house of the settlement it paid
  if (doc.kind === "PAYMENT" && user.houseIds) {
    const other = await db.settlementPayment.findFirst({ where: { documentId: doc.id, settlement: { auctionHouseId: { notIn: user.houseIds } } }, select: { id: true } });
    if (other) throw forbidden();
  }
  return { bytes: await storage().getBuffer(doc.storageKey), fileName: doc.fileName, mimeType: doc.mimeType };
}
