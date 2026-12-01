import { authenticatePortal } from "@/server/auth/principal";
import { notFound } from "@/server/errors";
import { route } from "@/server/http";
import { serveAsset } from "@/server/services/asset-read";
import { ownPhoto } from "@/server/services/consignor-portal";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string; kind: string }> };

/**
 * A photo of one of the consignor's own books, served from the existing derivatives (never copied). Thumbnail and
 * preview only: no originals, no RAW, no downloads. Any other photo id is a 404, whoever it belongs to.
 */
export const GET = route<Ctx>(async (req, { params }) => {
  const p = await authenticatePortal(req);
  const { id, kind } = await params;
  if (kind !== "thumb" && kind !== "preview") throw notFound("התמונה");
  return serveAsset(p.organizationId, await ownPhoto(p, id), kind);
});
