import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { AppError } from "@/server/errors";
import { addDocument, listDocuments, MAX_DOCUMENT_BYTES } from "@/server/finance/documents";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "agreement.manage");
  const id = z.string().uuid().parse((await params).id);
  return json({ documents: await listDocuments(user, id) });
});

/** multipart: file, kind (AGREEMENT | PAYMENT), title, agreementDate, notes, replacesId */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req);
  const id = z.string().uuid().parse((await params).id);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_DOCUMENT_BYTES + 100_000) throw new AppError("PAYLOAD_TOO_LARGE", "הקובץ גדול מ-20MB");
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !(file instanceof File)) throw new AppError("VALIDATION", "לא צורף קובץ");
  const text = (k: string) => (typeof form.get(k) === "string" ? (form.get(k) as string) : null);
  return json(
    await addDocument(user, id, {
      kind: text("kind") === "PAYMENT" ? "PAYMENT" : "AGREEMENT",
      title: text("title") ?? "",
      agreementDate: text("agreementDate"),
      notes: text("notes"),
      replacesId: text("replacesId") || null,
      fileName: file.name,
      bytes: Buffer.from(await file.arrayBuffer()),
    }),
  );
});
