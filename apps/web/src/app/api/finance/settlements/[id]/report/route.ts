import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { contentDisposition, route } from "@/server/http";
import { AppError } from "@/server/errors";
import { previewReport, settlementPdf } from "@/server/finance/report";
import { RendererUnavailable } from "@/server/design/render";

export const runtime = "nodejs";
export const maxDuration = 120;

/** ?format=html previews in the browser; otherwise the PDF (?download=1 saves it) */
export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "settlement.report");
  const id = z.string().uuid().parse((await params).id);
  const sp = new URL(req.url).searchParams;
  const privately = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
  if (sp.get("format") === "html") {
    return new Response(await previewReport(user, id), { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:", ...privately } });
  }
  try {
    const { pdf, fileName } = await settlementPdf(user, id);
    return new Response(new Uint8Array(pdf), { headers: { "content-type": "application/pdf", "content-disposition": contentDisposition(fileName, !sp.has("download")), ...privately } });
  } catch (err) {
    if (err instanceof RendererUnavailable) throw new AppError("INTERNAL", err.message);
    throw err;
  }
});
