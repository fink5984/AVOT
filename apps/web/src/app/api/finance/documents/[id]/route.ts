import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { contentDisposition, route } from "@/server/http";
import { readDocument } from "@/server/finance/documents";

export const runtime = "nodejs";

/** the only way to read a consignor's document; ?download=1 saves it, otherwise it opens in the browser */
export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req);
  const id = z.string().uuid().parse((await params).id);
  const doc = await readDocument(user, id);
  return new Response(new Uint8Array(doc.bytes), {
    headers: {
      "content-type": doc.mimeType,
      "content-disposition": contentDisposition(doc.fileName, !new URL(req.url).searchParams.has("download")),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
